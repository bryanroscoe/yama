"""The real scan photos as v2's test set, on the server only (they are people's photos).

    python <lab>/v2/corpus.py EXPORT_DIR DB_URI

EXPORT_DIR is `yama-server scan-samples-export`'s output (manifest.jsonl, <id>.jpg); DB_URI a read-only
SQLite URI of Yama's database (printings and scan_timings, to label each photo's artwork and finish).
Writes, under V2/corpus/meta (mode 700; never copied off the server):

- `photos.json`: every labelled photo (added or corrected, with corners and a card in the gallery):
  its artwork, name, day, capture session (owner and day), finish, surge, full art, glare, and stratum keys;
- `whole_u8.npy`: each photo's whole card at 224 x 224, cut at the corners the phone recorded, exactly as
  the app cuts it (common.warp_whole);

and corpus/meta/exclude.json: every artwork and card name any scan photo shows (labelled, guessed or
unconfirmed). Training never sees those (train.py, pbr_shards.py), and nothing of the corpus is used to
train, mine negatives or calibrate: the lock thresholds come from synthetic hold-out cards and training
negatives (eval.py). So every labelled photo is test data, in every stratum.
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
from multiprocessing import Pool

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import V2, base, gallery_rows, warp_whole  # noqa: E402

META = f"{V2}/corpus/meta"


def art_glare(rgb, quad):
    """web/src/scanner/glare.ts's clipped share of the art (as the 9 Dec audit ported it)."""
    a, b, c, d = [np.array(p, np.float32) for p in quad]
    h, w = rgb.shape[:2]
    gray = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]
    hits, gx, gy = 0, 24, 16
    for j in range(gy):
        v = 0.11 + (0.56 - 0.11) * (j + 0.5) / gy
        for i in range(gx):
            u = 0.08 + (0.92 - 0.08) * (i + 0.5) / gx
            x = int(round((1 - v) * ((1 - u) * a[0] + u * b[0]) + v * ((1 - u) * d[0] + u * c[0])))
            y = int(round((1 - v) * ((1 - u) * a[1] + u * b[1]) + v * ((1 - u) * d[1] + u * c[1])))
            ys = np.clip(np.arange(y - 1, y + 2), 0, h - 1)
            xs = np.clip(np.arange(x - 1, x + 2), 0, w - 1)
            hits += gray[np.ix_(ys, xs)].mean() >= 235.0
    return hits / (gx * gy)


def _crop(args):
    path, quad = args
    rgb = cv2.cvtColor(cv2.imread(path), cv2.COLOR_BGR2RGB)
    return warp_whole(rgb, quad), art_glare(rgb, quad), rgb.shape[:2]


def main():
    export, db_uri = sys.argv[1], sys.argv[2]
    os.makedirs(META, exist_ok=True)
    os.makedirs(f"{V2}/eval", exist_ok=True)
    rows = gallery_rows()
    by_ill = {}
    for k, r in enumerate(rows):
        by_ill.setdefault(r["illustration_id"], []).append(k)
    names = {base(r["name"]) for r in rows}
    db = sqlite3.connect(db_uri, uri=True)
    man = [json.loads(l) for l in open(f"{export}/manifest.jsonl") if l.strip()]
    ex_ill, ex_name = set(), set()
    photos = []
    for r in man:
        for k in ("label_name", "guess_name"):
            if r.get(k):
                ex_name.add(base(r[k]))
        for k in ("label_scryfall_id", "guess_scryfall_id"):
            if r.get(k):
                row = db.execute("SELECT illustration_id FROM printings WHERE scryfall_id = ?", (r[k],)).fetchone()
                if row and row[0]:
                    ex_ill.add(row[0])
        if r.get("guess_illustration_id"):
            ex_ill.add(r["guess_illustration_id"])
        if r["kind"] not in ("added", "corrected") or not r.get("quad") or not r.get("label_name"):
            continue
        name = base(r["label_name"])
        p = db.execute("SELECT illustration_id, set_code, collector_number, promo_types, frame_effects, border_color, full_art "
                       "FROM printings WHERE scryfall_id = ?", (r.get("label_scryfall_id") or "",)).fetchone()
        ill = p[0] if p else (r.get("guess_illustration_id") if r["kind"] == "added" else None)
        if name not in names:
            continue
        t = db.execute("SELECT detail FROM scan_timings WHERE owner_id = ? AND abs(julianday(created_at) - julianday(?)) * 86400 < 4 "
                       "ORDER BY abs(julianday(created_at) - julianday(?)) LIMIT 1", (r["owner_id"], r["created_at"], r["created_at"])).fetchone()
        finish = None
        if t:
            try:
                finish = json.loads(t[0]).get("finish")
            except Exception:
                pass
        promo, fe = ((p[3] or "") if p else ""), ((p[4] or "") if p else "")
        photos.append({
            "id": r["id"], "day": r["created_at"][:10], "session": f"{r['owner_id']}:{r['created_at'][:10]}",
            "name": name, "ill": ill, "in_gallery_ill": bool(ill and ill in by_ill),
            "set": p[1] if p else None, "num": p[2] if p else None, "finish": finish,
            "surge": "surgefoil" in promo.lower(),
            "full_art": bool(p and p[6]) or (p is not None and p[5] == "borderless") or any(k in fe.lower() for k in ("borderless", "extendedart", "showcase")),
            "mode": r.get("mode"), "source": r.get("source"), "quad": json.loads(r["quad"]) if isinstance(r["quad"], str) else r["quad"],
        })
        if ill:
            ex_ill.add(ill)
        ex_name.add(name)
    arr = np.lib.format.open_memmap(f"{META}/whole_u8.npy", "w+", np.uint8, (len(photos), 224, 224, 3))
    with Pool(4) as pool:
        for k, (u8, g, hw) in enumerate(pool.imap(_crop, [(f"{export}/{p['id']}.jpg", p["quad"]) for p in photos], chunksize=8)):
            arr[k] = u8
            photos[k]["glare"] = round(float(g), 4)
            photos[k]["hw"] = list(hw)
    arr.flush()
    for p in photos:
        p["path"] = f"{export}/{p['id']}.jpg"
    json.dump(photos, open(f"{META}/photos.json", "w"))
    json.dump({"illustration_ids": sorted(ex_ill), "names": sorted(ex_name)}, open(f"{V2}/corpus/meta/exclude.json", "w"))
    sessions = {p["session"] for p in photos}
    print(f"{len(photos)} labelled photos ({sum(p['in_gallery_ill'] for p in photos)} with their artwork in the gallery) "
          f"in {len(sessions)} sessions; {len(ex_ill)} artworks and {len(ex_name)} names left out of training")


if __name__ == "__main__":
    main()
