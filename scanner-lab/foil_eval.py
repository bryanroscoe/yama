"""Foil by its sheen, measured on real scan photos (docs/scanner.md, "Foils the sheen missed").

A port of web/src/scanner/foil.ts `cardSheen`: the text box of the 640 px frame the phone read,
32 x 12 points (3 x 3 means), the brighter half (the paper) in Lab; its spread (std a + std b) and
its hues (60-degree sectors away from its own cast holding 6% of the points at chroma 10 or more).
Each photo is the JPEG the scanner saved, which may be a later frame than the one whose sheen the
phone judged, and JPEG alone can move a hue: these are estimates for the saved photos, not a replay
of the phone's verdicts. It scores the photos' finishes under the shipped rule and the rule before it, by the name split
corpus_dataset.py uses, so a threshold is never judged on the names it was picked on alone.

    python3 foil_eval.py --corpus DIR [--corpus DIR ...] --labels labels.json --printings printings.json

labels.json maps a photo id to {"finish": "foil" | "nonfoil", "source": "..."}: a finish a person
checked (Bryan's photo of his foils, a receipt), or the collection's when that printing is held in
one finish only. Photos without one are left out. printings.json maps a Scryfall id to its
`full_art` and `border_color`: printings with no text box aren't judged (foil.ts `hasTextBox`).
Both files hold people's data: keep them outside the repository, with the corpus.
"""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np

from corpus_dataset import split_for

BOX = (0.10, 0.64, 0.90, 0.87)
GX, GY = 32, 12

RULES = {
    # Before 3 Dec 2026: spread 10 or more over three hues or more.
    'three hues': lambda s, h: s >= 10 and h >= 3,
    # Since: that, or spread 12 or more over two hues (foil.ts FOIL_WEAK_*; never sure on its own).
    'two hues over 12': lambda s, h: (s >= 10 and h >= 3) or (s >= 12 and h >= 2),
}


def lab(rgb):
    v = rgb / 255.0
    v = np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)
    r, g, b = v[:, 0], v[:, 1], v[:, 2]
    x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883
    f = lambda t: np.where(t > 0.008856, np.cbrt(t), 7.787 * t + 16 / 116)
    return np.stack([116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))], 1)


def sheen(rgb, quad):
    """(spread, hues) of the text box, as foil.ts `cardSheen` measures it."""
    a, b, c, d = [np.asarray(p, float) for p in quad]
    h, w = rgb.shape[:2]
    pts = []
    for j in range(GY):
        v = BOX[1] + (BOX[3] - BOX[1]) * (j + 0.5) / GY
        for i in range(GX):
            u = BOX[0] + (BOX[2] - BOX[0]) * (i + 0.5) / GX
            x = (1 - v) * ((1 - u) * a[0] + u * b[0]) + v * ((1 - u) * d[0] + u * c[0])
            y = (1 - v) * ((1 - u) * a[1] + u * b[1]) + v * ((1 - u) * d[1] + u * c[1])
            xi, yi = int(np.floor(x + 0.5)), int(np.floor(y + 0.5))
            ys = np.clip(np.arange(yi - 1, yi + 2), 0, h - 1)
            xs = np.clip(np.arange(xi - 1, xi + 2), 0, w - 1)
            pts.append(rgb[np.ix_(ys, xs)].reshape(-1, 3).mean(0))
    L = lab(np.array(pts))
    paper = L[L[:, 0] >= np.median(L[:, 0])]
    A, B = paper[:, 1], paper[:, 2]
    da, db = A - np.median(A), B - np.median(B)
    far = np.hypot(da, db) >= 10
    deg = (np.degrees(np.arctan2(db[far], da[far])) + 360) % 360
    counts = np.bincount(np.minimum(5, (deg // 60).astype(int)), minlength=6)
    return float(A.std() + B.std()), int((counts / len(paper) >= 0.06).sum())


def score(rows, rule):
    pos = [r for r in rows if r['foil']]
    neg = [r for r in rows if not r['foil']]
    tp = sum(rule(r['spread'], r['hues']) for r in pos)
    fp = sum(rule(r['spread'], r['hues']) for r in neg)
    return dict(foils=len(pos), found=tp, recall=tp / len(pos) if pos else None, nonfoils=len(neg),
                false_foils=fp, precision=tp / (tp + fp) if tp + fp else None)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--corpus', action='append', required=True)
    ap.add_argument('--labels', required=True)
    ap.add_argument('--printings', required=True)
    ap.add_argument('--out', help='write each photo\'s measure here (JSON; people\'s data)')
    args = ap.parse_args()
    labels = json.loads(Path(args.labels).read_text())
    printings = json.loads(Path(args.printings).read_text())
    rows, seen = [], set()
    for corpus in args.corpus:
        for line in (Path(corpus) / 'manifest.jsonl').read_text().splitlines():
            r = json.loads(line)
            lab_ = labels.get(r['id'])
            p = printings.get(r.get('label_scryfall_id') or '')
            if r['id'] in seen or not lab_ or not p or not r.get('quad') or p.get('full_art') or p.get('border_color') == 'borderless':
                continue
            seen.add(r['id'])
            rgb = cv2.cvtColor(cv2.imread(str(Path(corpus) / f"{r['id']}.jpg")), cv2.COLOR_BGR2RGB).astype(float)
            spread, hues = sheen(rgb, json.loads(r['quad']))
            rows.append(dict(id=r['id'], name=r['label_name'], split=split_for(r['label_name']), source=lab_['source'],
                             foil=lab_['finish'] == 'foil', spread=spread, hues=hues))
    report = {}
    groups = [('all', rows)] + [(f'split {s}', [r for r in rows if r['split'] == s]) for s in ('train', 'validation', 'test')]
    groups += [(f'source {s}', [r for r in rows if r['source'] == s]) for s in sorted({r['source'] for r in rows})]
    for name, rs in groups:
        report[name] = {rule: score(rs, fn) for rule, fn in RULES.items()}
    print(json.dumps(report, indent=1))
    if args.out:
        # Scored at full precision above; rounded only for reading.
        Path(args.out).write_text(json.dumps([{**r, 'spread': round(r['spread'], 2)} for r in rows]))


if __name__ == '__main__':
    main()
