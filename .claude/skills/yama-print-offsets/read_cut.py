# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "opencv-python-headless", "pymupdf"]
# ///
"""Lines up photos of a cut Yama sheet with the PDF it was printed from, and draws each card's four
edges enlarged with a scale, so the cut can be read to about 0.1 mm. Run it with `uv run`.

  read_cut.py cards PDF PAGE PHOTO --cards "1:747,1292 2:808,982 ..." --out DIR
  read_cut.py frame PDF PAGE PHOTO --gauges "1:184,973 2:925,1028 ..." --out DIR
  read_cut.py sum READINGS.json

cards   The cut cards in one photo. Each card by its number (across, then down, as the page reads)
        and about where its middle is in the photo, in pixels. Writes over-N.png, the print drawn in
        red over the photo, which must lie on it, and edges-*.png, the edges to read.
frame   The leftover front of a calibration sheet, for where the print sat on the paper. Each paper
        gauge by its number and where that number is in the photo. Writes over-frame.png and
        edges-frame.png.
sum     Averages opposite edges. READINGS.json holds what was read off the scales, per card or
        "frame": {"1": {"T": 0.8, "B": 0.7, "L": 0.1, "R": 0.2}, ...}.

Everything reads as the PDF's page reads, so record_print_calibration's upside_down stays false.
See SKILL.md beside this file, and docs/print-alignment.md for what the numbers mean.
"""

import argparse
import json
import re
import sys
from pathlib import Path

import cv2
import numpy as np
import pymupdf

K = 10  # px per mm the page is drawn at
M = 3  # mm of page kept round each card's cut line
REACH = 3  # mm of scale drawn each side of the line


def fail(why):
    sys.exit(f"read_cut.py: {why}")


def pins(text):
    """ "1:747,1292 2:808,982" as {1: (747, 1292), ...}."""
    out = {}
    for part in text.split():
        m = re.fullmatch(r"(\d+):(-?[\d.]+),(-?[\d.]+)", part)
        if not m:
            fail(f"{part!r} isn't a number and a place, like 1:747,1292")
        out[int(m[1])] = (float(m[2]), float(m[3]))
    return out


def pair(text, what, sep):
    try:
        a, b = text.lower().split(sep)
        return float(a), float(b)
    except ValueError:
        fail(f"{what}: two numbers with {sep!r} between them, not {text!r}")


class Page:
    """One page of the PDF, upright as it was laid out, and what its small print says it was made with."""

    def __init__(self, a):
        doc = pymupdf.open(a.pdf)
        if not 1 <= a.page <= len(doc):
            fail(f"the PDF has pages 1 to {len(doc)}")
        page = doc[a.page - 1]
        # A calibration sheet's back leaves the layout to its front's small print.
        text = " ".join(" ".join(p.get_text() for p in [page, *doc]).split())
        said = lambda pattern: re.search(pattern, text, re.IGNORECASE)
        n = r"\+?(-?\d+(?:\.\d+)?)"

        grid, bleed, gaps = said(r"(landscape|portrait) (\d+)x(\d+)"), said(rf"bleed {n}"), said(rf"gaps {n}x{n}")
        # Only beside the grid: a profile's own name may say either word.
        laid = grid and grid[1].lower()
        grid = pair(a.grid, "--grid", "x") if a.grid else grid and (float(grid[2]), float(grid[3]))
        bleed = a.bleed if a.bleed is not None else bleed and float(bleed[1])
        if not grid or bleed is None:
            fail("the small print doesn't say the sheet's columns, rows and bleed: give --grid 4x2 and --bleed 0.625, --back with what the backs were printed with, and --gap if the cards have one between them")
        self.cols, self.rows = int(grid[0]), int(grid[1])
        self.card = pair(a.card, "--card", "x")
        gap = pair(a.gap, "--gap", "x") if a.gap else (float(gaps[1]), float(gaps[2])) if gaps else (0.0, 0.0)
        self.pitch = (self.card[0] + 2 * bleed + gap[0], self.card[1] + 2 * bleed + gap[1])

        # A landscape layout is printed on a portrait page, turned a quarter.
        w, h = (v * 25.4 / 72 for v in (page.rect.width, page.rect.height))
        wide = (self.cols - 1) * self.pitch[0] + self.card[0] > w
        self.turned = w < h and (laid == "landscape" if laid else wide)
        pix = page.get_pixmap(dpi=round(25.4 * K * 2))
        image = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, pix.n)[:, :, :3][:, :, ::-1].copy()
        if self.turned:
            image = cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
            w, h = h, w
        self.w, self.h = w, h
        self.image = cv2.resize(image, (round(w * K), round(h * K)), interpolation=cv2.INTER_AREA)

        back = said(rf"Turn the backs {n}°, Backs right {n} mm, Backs down {n} mm") or said(rf"backs turn {n}°, R{n} D{n}") or said(rf"Back {n}° R{n} D{n}")
        self.back = tuple(float(v) for v in a.back.split(",")) if a.back else tuple(float(back[i]) for i in (1, 2, 3)) if back else (0.0, 0.0, 0.0)
        if len(self.back) != 3:
            fail("--back: turn, right and down, like 0.3,0.1,-1.9")
        if not back and not a.back:
            print("Note: the small print gives no back settings, which Yama leaves out when they are 0. Printed with others? Give --back turn,right,down.")
        shift = said(rf"grid R{n} D{n}") or said(rf"Grid right {n} mm, down {n} mm")
        self.grid = (float(shift[1]), float(shift[2])) if shift else (0.0, 0.0)
        turn = said(r"by hand, (same|other) end|duplex (long|short)")
        self.same_end = a.flip in ("long", "hand-same") if a.flip else turn and (turn[1] or turn[2]).lower() in ("same", "long")
        print(f"{w:.0f} x {h:.0f} mm, {self.cols} x {self.rows} cards, {self.pitch[0]:.2f} x {self.pitch[1]:.2f} mm apart; backs turned {self.back[0]}°, right {self.back[1]}, down {self.back[2]} mm; grid right {self.grid[0]}, down {self.grid[1]} mm")
        self.page, self.doc = page, doc  # a page goes with its document

    def middle(self, number):
        """A card's middle on the page before the backs are turned and moved, mm from the page's."""
        if not 1 <= number <= self.cols * self.rows:
            fail(f"card {number}: this sheet has 1 to {self.cols * self.rows}")
        c, r = (number - 1) % self.cols, (number - 1) // self.cols
        return ((c - (self.cols - 1) / 2) * self.pitch[0], (r - (self.rows - 1) / 2) * self.pitch[1])

    def cell(self, number, is_back):
        """The card as printed, `M` mm more each side, turned back upright."""
        x, y = self.middle(number)
        turn, right, down = self.back if is_back else (0.0, 0.0, 0.0)
        gx, gy = self.grid
        if is_back and (gx or gy):
            # Moved on the front, the grid moves the other way on the back along the edge it turns over.
            if self.same_end is None:
                fail("this sheet's grid is moved, and its small print doesn't say how it was turned over: give --flip")
            gx, gy = (-gx, gy) if self.same_end == (self.w <= self.h) else (gx, -gy)
        x, y = x + gx, y + gy
        a = np.radians(turn)
        rot = np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
        size = (round((self.card[0] + 2 * M) * K), round((self.card[1] + 2 * M) * K))
        at = (rot @ np.array([x + right, y + down]) + np.array([self.w, self.h]) / 2) * K
        m = np.hstack([rot, (at - rot @ np.array(size) / 2)[:, None]])
        return cv2.warpAffine(self.image, m, size, flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP, borderValue=(255, 255, 255))

    def gauges(self):
        """Where the paper gauges' numbers are, mm."""
        out = {}
        spans = [s for b in self.page.get_text("dict")["blocks"] for line in b.get("lines", []) for s in line["spans"]]
        # Smallest first: a gauge's own 4, 5 and 6 are set smaller than its number.
        for s in sorted(spans, key=lambda s: s["size"]):
            x0, y0, x1, y1 = (v * 25.4 / 72 for v in s["bbox"])
            x, y = (x0 + x1) / 2, (y0 + y1) / 2
            if self.turned:
                x, y = self.w - y, x
            if re.fullmatch(r"[1-8]", s["text"].strip()) and (min(x, self.w - x) < 9 or min(y, self.h - y) < 9):
                out[int(s["text"])] = (x, y)
        return out


def ink(gray, size):
    """How dark the print is against the paper round it, so light and shade don't count."""
    g = gray.astype(np.float32)
    paper = cv2.GaussianBlur(cv2.dilate(g, np.ones((int(size * 2) | 1,) * 2)), (0, 0), size)
    return np.clip((paper - g) / (paper + 1), 0, 0.6)


def refine(target, photo, h, mask, steps):
    """Moves `h` (page to photo) until the print in the photo lies on the page's."""
    cc = 0.0
    for blur, mode in steps:
        q = h[:2].copy() if mode == cv2.MOTION_AFFINE else h.copy()
        # OpenCV 5 takes the mask as the photo sees it.
        seen = cv2.warpPerspective(mask, h, (photo.shape[1], photo.shape[0]), flags=cv2.INTER_NEAREST)
        stop = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 300, 1e-7)
        cc, q = cv2.findTransformECC(cv2.GaussianBlur(target, (0, 0), max(blur, 1.5)), cv2.GaussianBlur(photo, (0, 0), max(0.3, blur * 0.4)), q, mode, stop, seen, 1)
        h = np.vstack([q, [0, 0, 1]]).astype(np.float32) if mode == cv2.MOTION_AFFINE else q
    return cc, h


def match_scales(cell, photo_ink, at, angle, scale):
    """A calibration sheet's card: fine black lines on white, found near `at` and then refined."""
    height, width = cell.shape[:2]
    target = ink(cv2.cvtColor(cell, cv2.COLOR_BGR2GRAY), 20)
    edge, m = int((M + 0.9) * K), 60
    small = cv2.GaussianBlur(target, (0, 0), 8)[edge : height - edge, edge : width - edge][m:-m, m:-m]
    best = None
    for s in (np.array([0.92, 0.96, 1, 1.04, 1.08]) if scale is None else np.array([1])) * (scale or at[2]) / K:
        # A card turned over in its place may lie either way up.
        for turn in (*np.arange(-6, 6.1, 1.5), *np.arange(174, 186.1, 1.5)):
            a = np.radians(angle + turn)
            rot = s * np.array([[np.cos(a), -np.sin(a)], [np.sin(a), np.cos(a)]])
            h = np.hstack([rot, (np.array(at[:2]) - rot @ [width / 2, height / 2])[:, None]])
            seen = cv2.GaussianBlur(cv2.warpAffine(photo_ink, h, (width, height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP), (0, 0), 8)
            _, score, _, found = cv2.minMaxLoc(cv2.matchTemplate(seen, small, cv2.TM_CCOEFF_NORMED))
            if best is None or score > best[0]:
                h[:, 2] += rot @ (np.array(found) - (edge + m))
                best = (score, h)
    mask = np.zeros((height, width), np.uint8)
    mask[edge : height - edge, edge : width - edge] = 255
    cc, h = refine(target, photo_ink, np.vstack([best[1], [0, 0, 1]]).astype(np.float32), mask, ((6, cv2.MOTION_AFFINE), (3, cv2.MOTION_HOMOGRAPHY), (1.2, cv2.MOTION_HOMOGRAPHY)))
    return h, f"match {cc:.2f}", cc > 0.5


def match_picture(cell, photo, at, scale):
    """A printed card: points of its picture found again in the photo."""
    height, width = cell.shape[:2]
    s = scale or at[2]
    # The card whichever way it is turned.
    reach = 0.5 * s * np.hypot(*(np.array([width, height]) / K))
    x0, y0 = (max(0, int(v - reach)) for v in at[:2])
    part = cv2.cvtColor(photo[y0 : int(at[1] + reach), x0 : int(at[0] + reach)], cv2.COLOR_BGR2GRAY)
    near = np.zeros(part.shape, np.uint8)
    cv2.circle(near, (int(at[0] - x0), int(at[1] - y0)), int(reach), 255, -1)
    up = 2
    page = cv2.resize(cv2.cvtColor(cell, cv2.COLOR_BGR2GRAY), None, fx=0.6, fy=0.6, interpolation=cv2.INTER_AREA)
    sift = cv2.SIFT_create(8000, contrastThreshold=0.005)
    ka, da = sift.detectAndCompute(page, None)
    kb, db = sift.detectAndCompute(cv2.resize(part, None, fx=up, fy=up, interpolation=cv2.INTER_CUBIC), cv2.resize(near, None, fx=up, fy=up))
    if da is None or db is None or len(kb) < 20:
        return None, "nothing to match there", False
    good = [m for m, n in cv2.BFMatcher().knnMatch(db, da, k=2) if m.distance < 0.8 * n.distance]
    if len(good) < 12:
        return None, f"only {len(good)} points match", False
    a = (np.float32([ka[m.trainIdx].pt for m in good]) + 0.5) / 0.6 - 0.5
    b = (np.float32([kb[m.queryIdx].pt for m in good]) + 0.5) / up - 0.5 + np.float32([x0, y0])
    h, kept = cv2.findHomography(a, b, cv2.USAC_MAGSAC, 1.0, maxIters=20000, confidence=0.9999)
    if h is None:
        return None, "its points don't lie on one card", False
    k = kept.ravel() > 0
    off = np.linalg.norm(cv2.perspectiveTransform(a[k][:, None].astype(np.float64), h)[:, 0] - b[k], axis=1).mean()
    # Points all in one corner would leave the far edges guessed.
    spread = (a[k].max(0) - a[k].min(0)) / [width, height]
    return h, f"{k.sum()} points, {off:.1f} px apart, across {spread[0]:.0%} by {spread[1]:.0%}", k.sum() >= 20 and spread.min() > 0.6


SIDES = {"T": None, "B": cv2.ROTATE_180, "L": cv2.ROTATE_90_CLOCKWISE, "R": cv2.ROTATE_90_COUNTERCLOCKWISE}


def strip(image, side, line, name, signs, width=960, zoom=5):
    """One edge, its outside at the top, with the reading written at each half millimetre."""
    turned = image if SIDES[side] is None else cv2.rotate(image, SIDES[side])
    top = max(0, round((line - REACH) * K))
    part = turned[top : round((line + REACH) * K)]
    out = cv2.resize(part, (width, part.shape[0] * zoom), interpolation=cv2.INTER_CUBIC).astype(float)
    lo, hi = np.percentile(out, 1), np.percentile(out, 99)
    out = np.clip((out - lo) / max(hi - lo, 1) * 235 + 10, 0, 255).astype(np.uint8)
    for i in range(-int(REACH * 2), int(REACH * 2) + 1):
        mm = i / 2
        y = round(((line + mm) * K - top) * zoom)
        if not 0 <= y < out.shape[0]:
            continue
        color = (0, 0, 255) if i == 0 else (0, 150, 0) if i % 2 == 0 else (200, 120, 0)
        for x in (0, width // 3, 2 * width // 3, width - 30):
            cv2.line(out, (x, y), (x + 30, y), color, 1)
        if i % 2 == 0:
            value = mm * signs[side]
            cv2.putText(out, f"{value:+.0f}" if i else "0", (34, y + 5), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 1, cv2.LINE_AA)
    cv2.putText(out, f"{name} {side}", (90, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (0, 0, 255), 2, cv2.LINE_AA)
    return cv2.copyMakeBorder(out, 0, 6, 0, 10, cv2.BORDER_CONSTANT, value=(255, 0, 255))


def over(page, seen):
    """The page's print in red over the photo."""
    dark = cv2.cvtColor(page, cv2.COLOR_BGR2GRAY) < 150
    out = seen.copy()
    out[dark] = (0.35 * out[dark] + 0.65 * np.array([0, 0, 255])).astype(np.uint8)
    return out


def photo_of(path):
    image = cv2.imread(path)  # turned upright by its own EXIF, as viewers show it
    if image is None:
        fail(f"can't read the photo {path}")
    print(f"photo {image.shape[1]} x {image.shape[0]} px: places are in these pixels")
    return image


def cards(a):
    page, photo, out = Page(a), photo_of(a.photo), Path(a.out)
    places = pins(a.cards)
    is_back = a.side == "back" or (a.side is None and a.back is not None) or (a.side is None and re.search(r"PAGE 2 \(BACK\)|, backs,", " ".join(page.page.get_text().split())) is not None)
    print("reading the", "backs" if is_back else "fronts")
    # The cards' places in the photo say roughly how the sheet lies in it.
    numbers = sorted(places)
    angle, scale = a.angle, a.scale
    guess = 1.0
    if len(numbers) > 1:
        # Laid out as on the page, or each card turned over where it lay, which mirrors the layout.
        seen = np.float32([places[n] for n in numbers])
        fits = []
        for mirror in (1, -1):
            src = np.float32([page.middle(n) for n in numbers]) * np.float32([mirror, 1])
            fit, _ = cv2.estimateAffinePartial2D(src, seen, method=cv2.LMEDS)
            if fit is not None:
                fits.append((float(np.median(np.linalg.norm(src @ fit[:, :2].T + fit[:, 2] - seen, axis=1))), mirror == -1, fit))
        if fits:
            _, turned_over, fit = min(fits, key=lambda f: f[0])
            guess = float(np.hypot(fit[0, 0], fit[1, 0]))
            angle = float(np.degrees(np.arctan2(fit[1, 0], fit[0, 0]))) if angle is None else angle
            if turned_over and a.angle is None:
                print("the cards lie as if each was turned over in its place")
    elif scale is None or angle is None:
        fail("one card alone: give --angle and --scale")
    print(f"the cards lie turned about {angle or 0:.0f}° at about {scale or guess:.2f} px per mm")
    photo_ink = ink(cv2.cvtColor(photo, cv2.COLOR_BGR2GRAY), 2 * (scale or guess))
    out.mkdir(parents=True, exist_ok=True)
    signs = {"T": 1, "L": 1, "B": -1, "R": -1}
    rows = {"TB": [], "LR": []}
    unsure = []
    for n in numbers:
        cell = page.cell(n, is_back)
        at = (*places[n], guess)
        try:
            h, said, ok = match_picture(cell, photo, at, scale) if a.match == "picture" else match_scales(cell, photo_ink, at, angle or 0, scale)
        except cv2.error:
            h, said, ok = None, "it doesn't line up", False
        print(f"card {n}: {said}{'' if ok else '  <- check it'}")
        if not ok:
            unsure.append(n)
        if h is None:
            continue
        seen = cv2.warpPerspective(photo, h, (cell.shape[1], cell.shape[0]), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP)
        cv2.imwrite(str(out / f"over-{n}.png"), np.hstack([seen, over(cell, seen)]) if a.match == "scales" else np.hstack([seen, cell]))
        for pairing, strips in rows.items():
            strips.append(np.hstack([strip(seen, side, M, f"card {n}", signs) for side in pairing]))
    for pairing, strips in rows.items():
        for i in range(0, len(strips), 4):
            cv2.imwrite(str(out / f"edges-{pairing}-{i // 4 + 1}.png"), np.vstack(strips[i : i + 4]))
    print(f"Look at over-*.png first{', cards ' + ', '.join(map(str, unsure)) + ' above all' if unsure else ''}, then read edges-*.png in {out}: the mark nearest where the card ends.")


def frame(a):
    page, photo, out = Page(a), photo_of(a.photo), Path(a.out)
    there = page.gauges()
    places = {n: p for n, p in pins(a.gauges).items() if n in there}
    if len(places) < 4:
        fail(f"give at least four of this page's gauges; it has {', '.join(map(str, sorted(there))) or 'none'}")
    pad = 5
    image = cv2.copyMakeBorder(page.image, *(pad * K,) * 4, cv2.BORDER_CONSTANT, value=(255, 255, 255))
    spot = lambda n: [(there[n][0] + pad) * K, (there[n][1] + pad) * K]
    h, _ = cv2.findHomography(np.float32([spot(n) for n in places]), np.float32([places[n] for n in places]))
    if h is None:
        fail("those gauges don't make a sheet of paper: check which number is where")
    h = h.astype(np.float32)
    scale = float(np.sqrt(abs(np.linalg.det(h[:2, :2])))) * K
    page_ink, photo_ink = ink(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), 20), ink(cv2.cvtColor(photo, cv2.COLOR_BGR2GRAY), 1.7 * scale)

    def round_gauge(n):
        """A gauge and its number: along the edge, and in from it, as slices of `image`."""
        x, y = there[n]
        wide, high = (13, 3.5) if min(y, page.h - y) < 9 else (3.5, 13)
        cut = lambda v, half, end: slice(int((max(v - half, 1.5) + pad) * K), int((min(v + half, end - 1.5) + pad) * K))
        return cut(y, high, page.h), cut(x, wide, page.w)

    mask = np.zeros(image.shape[:2], np.uint8)
    for n in places:
        mask[round_gauge(n)] = 255
    try:
        cc, h = refine(page_ink, photo_ink, h, mask, tuple((b, cv2.MOTION_HOMOGRAPHY) for b in (10, 5, 2)))
        print(f"all gauges together: match {cc:.2f}")
    except cv2.error:
        print("the gauges don't line up together: using the places given")
    whole = cv2.warpPerspective(photo, h, (image.shape[1], image.shape[0]), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP)
    out.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out / "over-frame.png"), cv2.resize(over(image, whole), None, fx=0.6, fy=0.6, interpolation=cv2.INTER_AREA))

    # A frame with its cards out never lies flat, so each edge is read beside a gauge lined up by itself.
    strips = []
    smooth = lambda v: cv2.GaussianBlur(v, (0, 0), 2)
    whole_ink = smooth(cv2.warpPerspective(photo_ink, h, (image.shape[1], image.shape[0]), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP))
    reach = 3 * K
    for n in sorted(places):
        rows, cols = round_gauge(n)
        room = cv2.copyMakeBorder(whole_ink, *(reach,) * 4, cv2.BORDER_CONSTANT)[rows.start : rows.stop + 2 * reach, cols.start : cols.stop + 2 * reach]
        _, cc, _, found = cv2.minMaxLoc(cv2.matchTemplate(room, smooth(page_ink)[rows, cols], cv2.TM_CCOEFF_NORMED))
        move = np.float32([[1, 0, found[0] - reach], [0, 1, found[1] - reach], [0, 0, 1]])
        own = h @ move
        x, y = there[n]
        side = min((("T", y), ("B", page.h - y), ("L", x), ("R", page.w - x)), key=lambda v: v[1])[0]
        print(f"gauge {n} ({side}): match {cc:.2f}{'' if cc > 0.6 else '  <- leave it out'}")
        seen = cv2.warpPerspective(photo, own, (image.shape[1], image.shape[0]), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP)
        near = seen[:, cols] if side in "TB" else seen[rows, :]
        drawn = image[:, cols] if side in "TB" else image[rows, :]
        strips.append(np.hstack([strip(near, side, pad, f"gauge {n}", dict.fromkeys(SIDES, 1)), strip(over(drawn, near), side, pad + 3, "should lie on it", dict.fromkeys(SIDES, 1))]))
    cv2.imwrite(str(out / "edges-frame.png"), np.vstack(strips))
    print(f"In {out}/edges-frame.png read where the paper ends beside each gauge, and average the gauges of an edge (T, B, L, R).")


def total(a):
    read = json.loads(Path(a.readings).read_text())
    done = {}
    for name, edges in read.items():
        missing = [e for e in "TBLR" if not isinstance(edges.get(e), (int, float))]
        if missing:
            fail(f"{name}: no reading for {', '.join(missing)}")
        if name == "frame":
            # On every edge of the frame plus is inside the page: the print sits nearer that edge.
            print(f"the print sits {(edges['R'] - edges['L']) / 2:+.2f} mm right and {(edges['B'] - edges['T']) / 2:+.2f} mm down of the middle of the paper")
            continue
        for pairing, what in (("TB", "height"), ("LR", "width")):
            apart = edges[pairing[1]] - edges[pairing[0]]
            if abs(apart) > 0.5:
                print(f"card {name}: its {what} reads {apart:+.2f} mm off the cutter's: check {pairing[0]} and {pairing[1]}")
        done[name] = {"right": round((edges["L"] + edges["R"]) / 2, 3), "down": round((edges["T"] + edges["B"]) / 2, 3)}
    if done:
        print("each card, for cut_backs:", json.dumps(done))
        print("their average, for cut_fronts:", json.dumps({k: round(float(np.mean([c[k] for c in done.values()])), 3) for k in ("right", "down")}))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="what", required=True)
    for name, run in (("cards", cards), ("frame", frame)):
        q = sub.add_parser(name)
        q.set_defaults(run=run)
        q.add_argument("pdf")
        q.add_argument("page", type=int, help="the page of the PDF, from 1")
        q.add_argument("photo")
        q.add_argument("--out", required=True, help="an empty folder outside the repository")
        q.add_argument("--grid", help="columns x rows, when the small print doesn't say: 4x2")
        q.add_argument("--bleed", type=float, help="mm, when the small print doesn't say")
        q.add_argument("--card", default="63x88", help="the cut card, mm (default 63x88)")
        q.add_argument("--gap", help="between cards beyond the bleed, mm, when the small print doesn't say")
        q.add_argument("--flip", choices=("long", "short", "hand", "hand-same"), help="how the sheet was turned over; only matters when its grid is moved")
        q.add_argument("--back", help="turn,right,down the backs were printed with, when the small print doesn't say")
        if name == "cards":
            q.add_argument("--cards", required=True, help='"1:747,1292 2:808,982"')
            q.add_argument("--match", choices=("scales", "picture"), default="scales", help="scales: a calibration sheet (default). picture: printed cards")
            q.add_argument("--side", choices=("front", "back"), help="when the small print doesn't say")
            q.add_argument("--angle", type=float, help="degrees clockwise the page lies turned in the photo, when the cards aren't laid out as on the page")
            q.add_argument("--scale", type=float, help="px per mm in the photo, likewise")
        else:
            q.add_argument("--gauges", required=True, help='"1:184,973 2:925,1028"')
    q = sub.add_parser("sum")
    q.set_defaults(run=total)
    q.add_argument("readings")
    a = p.parse_args()
    a.run(a)


if __name__ == "__main__":
    main()
