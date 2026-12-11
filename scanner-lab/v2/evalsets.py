"""Scenes with known corners for v2's checks, each a frame and a quad, so every model (v2's whole-card crop and
the shipped models' 17 frame cuts) reads the very same pixels.

    python <lab>/v2/evalsets.py SET [SET ...]

Sets, under V2/tmp/evalsets/<set>/ (`<k>.jpg`, `labels.jsonl`):
- `holdout`:   synthetic hold-out cards (common.synth_holdout, never trained on), two sim.py captures each.
               Calibration: the lock thresholds are chosen here and on `negs_train`.
- `negs_train`: 1,000 training negatives (negatives/train.jsonl), one capture each. Calibration only.
- `oog`:       the held-out out-of-game cards (negatives/eval.jsonl: unseen Yu-Gi-Oh! and Digimon), a flat
               read and a capture each. Test only.
- `backs`:     the 475 quarantined MPCFill card backs, a flat read and a capture each. Test only (never trained).
- `visions`:   the 500 public Visions photos of several real cards; each titled card's corners estimated from
               its title's polygon (the title bar is the card's top strip), labelled by the title's text.
- `tcgar`:     TCG-AR's real webcam Pokemon cards (if V2/data/tcgar exists), both ways up. Test only.
"""
from __future__ import annotations

import glob
import json
import os
import sys
from multiprocessing import Pool

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, V2, base, gallery_rows, md5i, synth_holdout  # noqa: E402

OUT = f"{V2}/tmp/evalsets"


def _render(args):
    path, seed, flat = args
    from sim import render
    bgr = cv2.imread(path)
    if bgr is None:
        return None
    card = cv2.resize(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB), (488, 680), interpolation=cv2.INTER_AREA)
    if flat:
        return card, [[0, 0], [488, 0], [488, 680], [0, 680]]
    rng = np.random.default_rng(seed)
    img, q, _ = render(card, rng, rng.uniform(0.2, 2.0), 0.75)
    return img, np.asarray(q, np.float32).tolist()


def write_set(name, jobs, labels):
    d = f"{OUT}/{name}"
    os.makedirs(d, exist_ok=True)
    with Pool(6) as pool, open(f"{d}/labels.jsonl", "w") as lf:
        for k, res in enumerate(pool.imap(_render, jobs, chunksize=4)):
            if res is None:
                continue
            img, q = res
            cv2.imwrite(f"{d}/{k}.jpg", cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])
            lf.write(json.dumps({"k": k, "quad": q, **labels[k]}) + "\n")
    print(name, len(jobs), flush=True)


def negs(jsonl):
    return [json.loads(l) for l in open(f"{DATA}/negatives/{jsonl}") if l.strip()]


def title_quad(poly):
    """A card's corners from its title polygon: the title bar runs across the card's top, about 0.84 of
    its width, its top edge ~4.5% of the card's height down."""
    p = np.asarray(poly, np.float64).reshape(4, 2)
    tl, tr, br, bl = p
    across = tr - tl
    width = np.linalg.norm(across) / 0.84
    ux = across / max(np.linalg.norm(across), 1e-6)
    uy = np.array([-ux[1], ux[0]])
    if np.dot(uy, (bl + br) / 2 - (tl + tr) / 2) < 0:
        uy = -uy
    centre_top = (tl + tr) / 2 - uy * 0.045 * width * 88 / 63
    h = width * 88 / 63
    a = centre_top - ux * width / 2
    b = centre_top + ux * width / 2
    return [a.tolist(), b.tolist(), (b + uy * h).tolist(), (a + uy * h).tolist()]


def visions():
    d = f"{OUT}/visions"
    os.makedirs(d, exist_ok=True)
    names = {base(r["name"]).lower(): base(r["name"]) for r in gallery_rows()}
    root = f"{DATA}/public_mtg/visions_datasets"
    n = 0
    with open(f"{d}/labels.jsonl", "w") as lf:
        for l in open(f"{root}/manifest.jsonl"):
            m = json.loads(l)
            img = os.path.join(DATA, m["path"])
            gt = f"{root}/{m['annotations'][0]}"
            if not os.path.exists(gt):
                continue
            for line in open(gt, encoding="utf-8-sig"):
                parts = line.strip().split(",")
                if len(parts) < 9:
                    continue
                text = ",".join(parts[8:]).strip()
                if text in ("###", "") or text.lower() not in names:
                    continue
                q = title_quad([float(x) for x in parts[:8]])
                lf.write(json.dumps({"path": img, "quad": q, "name": names[text.lower()]}) + "\n")
                n += 1
    print("visions", n)


def tcgar():
    """TCG-AR's real evaluation boards (Pokemon cards under webcams, 51 boards): out-of-game
    cards. Its annotation corners go round the card; the short edge first means upright,
    so each card is read both ways up (corners rotated by two)."""
    d = f"{OUT}/tcgar"
    os.makedirs(d, exist_ok=True)
    root = f"{DATA}/tcgar/real"
    n = 0
    with open(f"{d}/labels.jsonl", "w") as lf:
        for ann in sorted(glob.glob(f"{root}/annotations_identity/*.txt")):
            stem = os.path.splitext(os.path.basename(ann))[0]
            img = next((p for p in glob.glob(f"{root}/images/{stem}.*")), None)
            if img is None:
                continue
            for line in open(ann):
                parts = line.split()
                if len(parts) < 9:
                    continue
                p = np.asarray([float(x) for x in parts[:8]]).reshape(4, 2)
                if np.linalg.norm(p[1] - p[0]) > np.linalg.norm(p[2] - p[1]):
                    p = np.roll(p, -1, axis=0)
                for turn in (0, 2):
                    q = np.roll(p, -turn, axis=0).tolist()
                    lf.write(json.dumps({"path": img, "quad": q, "card": parts[8], "turn": turn}) + "\n")
                    n += 1
    print("tcgar", n, flush=True)


def main():
    rows = gallery_rows()
    for s in sys.argv[1:]:
        if s == "holdout":
            hold = [r for r in rows if synth_holdout(r)]
            jobs = [(r["image"], md5i(r["id"]) % 2**31 + k, False) for r in hold for k in range(2)]
            write_set(s, jobs, [{"id": r["id"], "ill": r["illustration_id"], "name": base(r["name"])} for r in hold for _ in range(2)])
        elif s == "negs_train":
            pool = negs("train.jsonl")
            pick = [pool[i] for i in np.random.default_rng(11).permutation(len(pool))[:1000]]
            write_set(s, [(os.path.join(DATA, n["path"]), md5i(n["path"]) % 2**31, False) for n in pick], [{"family": n["family"]} for n in pick])
        elif s in ("oog", "backs"):
            pool = negs("eval.jsonl" if s == "oog" else "quarantine.jsonl")
            jobs, labels = [], []
            for n in pool:
                for flat in (True, False):
                    jobs.append((os.path.join(DATA, n["path"]), md5i(n["path"]) % 2**31, flat))
                    labels.append({"family": n["family"], "card": n.get("card_id"), "flat": flat})
            write_set(s, jobs, labels)
        elif s == "visions":
            visions()
        elif s == "tcgar":
            if not os.path.isdir(f"{DATA}/tcgar/real"):
                print("tcgar: not on this server", flush=True)
                continue
            tcgar()


if __name__ == "__main__":
    main()
