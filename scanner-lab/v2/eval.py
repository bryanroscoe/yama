"""Head-to-head checks of v2 art models against the shipped ones, on the same pixels.

    python <lab>/v2/eval.py OUT.json LABEL=SPEC [LABEL=SPEC ...]

SPEC is `v2:<model .pt|.onnx|.tflite>:<gallery .ygv2>` (a whole-card model searching the shipped int8 gallery
exactly as the app does) or `cuts:<checkpoint>` (a shipped 17-cut model, e.g. yama-art-20261202.pt, scored
through the bundle's gallery and the served art supplement, as phones score it; needs OLD_CODE, the
2026-12-09 run's code folder, and its `lab/` with the pinned bundle).

Lock rules: the shipped models keep theirs (top >= 0.82, or >= 0.65 and 0.10 ahead of the next card). A v2
gallery's rule is calibrated here, only on synthetic hold-out cards and training negatives (evalsets.py
`holdout`, `negs_train`): the most locks with no wrong lock, at most 1% of hold-out cards locking when their
own artwork is hidden, and at most 0.5% of training negatives locking. No real photo, and no test negative,
has any say in it.

Sets: the real scan photos by stratum (corpus.py; on the server only), `oog` (unseen Yu-Gi-Oh! and Digimon),
`backs` (MPCFill backs: false locks against Magic fronts, and back-to-back retrieval), `visions` (public
photos), `holdout` (synthetic). Writes aggregate numbers only to OUT.json; per-photo rows go to
OUT.private.json beside it (people's data: stays on the server).
"""
from __future__ import annotations

import collections
import json
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import V2, base, warp_whole  # noqa: E402
from embedders import load_embedder  # noqa: E402

SETS = f"{V2}/tmp/evalsets"
META = f"{V2}/corpus/meta"

STRATA = [
    ("all", lambda p: True),
    ("plain (no glare, not foil, not full art)", lambda p: p["glare"] < 0.01 and p["finish"] not in ("foil", "etched") and not p["surge"] and not p["full_art"]),
    ("foil or etched", lambda p: p["finish"] in ("foil", "etched")),
    ("surge-tagged printings", lambda p: p["surge"]),
    ("proxies", lambda p: p["finish"] == "proxy"),
    ("glare < 1%", lambda p: p["glare"] < 0.01),
    ("glare 1-3%", lambda p: 0.01 <= p["glare"] < 0.03),
    ("glare >= 3%", lambda p: p["glare"] >= 0.03),
    ("full art / borderless / showcase / extended", lambda p: p["full_art"]),
    ("Nov 23 session", lambda p: p["day"] == "2026-11-23"),
    ("Dec 6 sleeved deck check", lambda p: p["day"] == "2026-12-06"),
    ("Dec 1 surge/foil session", lambda p: p["day"] == "2026-12-01"),
    ("since Dec 3", lambda p: p["day"] >= "2026-12-03"),
    ("pile or binder mode", lambda p: (p.get("mode") or "") in ("pile", "binder")),
]

SHIPPED_RULE = (0.65, 0.10, 0.82)


def lock(top, lead, rule):
    a, m, sure = rule
    return top >= sure or (top >= a and lead >= m)


# ---- scorers ------------------------------------------------------------------------------------------

class V2Model:
    def __init__(self, model, gallery):
        from gallery import read_ygv2
        head, q, scale, pen = read_ygv2(gallery)
        self.G = (q.astype(np.float32) * scale[:, None])
        self.pen = np.asarray(pen, np.float32)
        cols = head["columns"]
        self.names = np.array([base(r[cols.index("name")]) for r in head["rows"]])
        self.ills = [r[cols.index("illustration_id")] for r in head["rows"]]
        self.rows_of = collections.defaultdict(list)
        for i, n in enumerate(self.names):
            self.rows_of[n].append(i)
        self.emb = load_embedder(model)
        self.rule = None

    def embed(self, rgb, quad):
        return self.emb(warp_whole(rgb, quad)[None])[0]

    def scores(self, e):
        return self.G @ e - self.pen

    def read(self, s, hide=None):
        if hide is not None and hide in self.rows_of:
            s = s.copy()
            s[self.rows_of[hide]] = -9
        idx = np.argpartition(-s, 64)[:64]
        idx = idx[np.argsort(-s[idx])]
        top = self.names[idx[0]]
        nxt = next((float(s[j]) for j in idx[1:] if self.names[j] != top), -1.0)
        return float(s[idx[0]]), float(s[idx[0]]) - nxt, top, int(idx[0])


class CutsModel:
    def __init__(self, ckpt):
        old = os.environ["OLD_CODE"]
        os.environ.setdefault("W", os.path.dirname(old))
        sys.path.insert(0, old)
        import torch
        import importlib.util
        spec = importlib.util.spec_from_file_location("old_common", f"{old}/common.py")  # the 9 Dec run's common.py
        oc = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(oc)
        self.oc, self.torch = oc, torch
        self.dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.net = oc.load_any(f"small:{ckpt}" if ckpt != "small" else "small").to(self.dev).eval()
        G = oc.load_gallery(True)
        self.sc = oc.Scorer(G, self.dev)
        self.names = self.sc.names
        self.ills = G["ills"]
        self.front = oc.front_session(4)
        self.rule = SHIPPED_RULE

    def embed(self, rgb, quad):
        with self.torch.no_grad():
            return self.net(self.oc.to_tensor_u8(self.oc.cuts_u8(self.front, rgb, quad), self.dev))

    def scores(self, e):
        return self.sc.scores(e)

    def read(self, s, hide=None):
        top, lead, nm, _, i = self.sc.read(s, hide)
        return top, lead, nm, i


def load(spec):
    kind, _, rest = spec.partition(":")
    if kind == "v2":
        model, gallery = rest.rsplit(":", 1)
        return V2Model(model, gallery)
    return CutsModel(rest)


# ---- sets -----------------------------------------------------------------------------------------------

def read_set(name):
    d = f"{SETS}/{name}"
    for l in open(f"{d}/labels.jsonl"):
        r = json.loads(l)
        path = r.get("path") or f"{d}/{r['k']}.jpg"
        bgr = cv2.imread(path)
        if bgr is not None:
            yield cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB), r["quad"], r


def calibrate(m):
    hold = [(m.scores(m.embed(rgb, q)), r) for rgb, q, r in read_set("holdout")]
    reads = [(m.read(s), m.read(s, hide=r["name"]), r["name"]) for s, r in hold]
    negs = [m.read(m.scores(m.embed(rgb, q))) for rgb, q, r in read_set("negs_train")]
    best = None
    # Only rules the app can apply as an affine map of its own scores onto the shipped rule
    # (score' = alpha * score + beta, so 0.82 / 0.65 / 0.10 hold unchanged): margin scales by
    # alpha, so sure - a must be 1.7 margins.
    for sure in np.arange(0.40, 1.001, 0.01):
        for mg in np.arange(0.02, 0.30, 0.005):
            a = sure - 1.7 * mg
            if a <= 0:
                continue
            if True:
                rule = (float(a), float(mg), float(sure))
                right = sum(lock(t[0], t[1], rule) and t[2] == n for t, _, n in reads)
                wrong = sum(lock(t[0], t[1], rule) and t[2] != n for t, _, n in reads)
                unk = sum(lock(u[0], u[1], rule) for _, u, _ in reads)
                neg = sum(lock(t[0], t[1], rule) for t in negs)
                if wrong == 0 and unk <= 0.01 * len(reads) and neg <= 0.005 * len(negs):
                    if best is None or right > best[0]:
                        best = (right, rule, unk, neg)
    m.rule = best[1] if best else (0.99, 0.5, 1.01)
    alpha = SHIPPED_RULE[1] / m.rule[1]
    beta = SHIPPED_RULE[2] - alpha * m.rule[2]
    return {"rule": {"a": round(m.rule[0], 3), "margin": round(m.rule[1], 3), "sure": round(m.rule[2], 3)},
            "app_calibration": [round(alpha, 4), round(beta, 4)] if best else None,
            "holdout_n": len(reads), "holdout_top1": sum(t[2] == n for t, _, n in reads),
            "holdout_locks": best[0] if best else 0, "holdout_unknown_locks": best[2] if best else None,
            "negs_train_n": len(negs), "negs_train_locks": best[3] if best else None}


def corpus(m):
    photos = json.load(open(f"{META}/photos.json"))
    per = []
    for p in photos:
        rgb = cv2.cvtColor(cv2.imread(p["path"]), cv2.COLOR_BGR2RGB)
        s = m.scores(m.embed(rgb, p["quad"]))
        top, lead, nm, i = m.read(s)
        t2, l2, _, _ = m.read(s, hide=p["name"])
        per.append(dict(top=top, lead=lead, right=nm == p["name"], right_ill=bool(p["ill"]) and m.ills[i] == p["ill"],
                        lock=lock(top, lead, m.rule), unk_lock=lock(t2, l2, m.rule)))
    out = {}
    for name, f in STRATA:
        idx = [k for k, p in enumerate(photos) if f(p)]
        if not idx:
            continue
        sub = [per[k] for k in idx]
        tops = [x["top"] for x in sub if x["right"]]
        out[name] = dict(n=len(sub), sessions=len({photos[k]["session"] for k in idx}), top1=sum(x["right"] for x in sub),
                         top1_artwork=sum(x["right_ill"] for x in sub), locks=sum(x["lock"] and x["right"] for x in sub),
                         wrong_locks=sum(x["lock"] and not x["right"] for x in sub), unknown_locks=sum(x["unk_lock"] for x in sub),
                         right_median=round(float(np.median(tops)), 3) if tops else None)
    private = [dict(id=photos[k]["id"], top=round(x["top"], 4), lead=round(x["lead"], 4), right=x["right"], lock=x["lock"]) for k, x in enumerate(per)]
    return out, private


def oog(m, name):
    res = collections.defaultdict(lambda: {"n": 0, "locks": 0, "tops": [], "onto": collections.Counter()})
    for rgb, q, r in read_set(name):
        top, lead, nm, _ = m.read(m.scores(m.embed(rgb, q)))
        g = res[r.get("family", name)]
        g["n"] += 1
        g["tops"].append(top)
        if lock(top, lead, m.rule):
            g["locks"] += 1
            g["onto"][nm] += 1
    return {k: dict(n=v["n"], locks=v["locks"], max=round(float(max(v["tops"])), 3), p99=round(float(np.percentile(v["tops"], 99)), 3),
                    median=round(float(np.median(v["tops"])), 3), locked_onto=v["onto"].most_common(5)) for k, v in res.items()}


def backs(m):
    flat, cap = {}, {}
    fp = {"n": 0, "locks": 0, "tops": []}
    for rgb, q, r in read_set("backs"):
        raw = m.embed(rgb, q)
        e = np.asarray(raw.cpu() if hasattr(raw, "cpu") else raw, np.float32)
        v = e.reshape(-1, e.shape[-1])[0]  # a cuts model: its first ("modern") cut
        v = v / max(np.linalg.norm(v), 1e-12)
        (flat if r["flat"] else cap)[r["card"]] = v
        top, lead, _, _ = m.read(m.scores(raw))
        fp["n"] += 1
        fp["tops"].append(top)
        fp["locks"] += lock(top, lead, m.rule)
    keys = sorted(set(flat) & set(cap))
    F = np.stack([flat[k] for k in keys])
    hit = sum(int(np.argmax(F @ cap[k]) == i) for i, k in enumerate(keys))
    return {"mtg_front_false_locks": fp["locks"], "n": fp["n"], "max_top": round(float(max(fp["tops"])), 3),
            "back_to_back_top1": hit, "back_to_back_n": len(keys)}


def visions(m):
    n = right = locks = wrong = 0
    for rgb, q, r in read_set("visions"):
        top, lead, nm, _ = m.read(m.scores(m.embed(rgb, q)))
        n += 1
        right += nm == r["name"]
        lk = lock(top, lead, m.rule)
        locks += lk and nm == r["name"]
        wrong += lk and nm != r["name"]
    return {"n": n, "top1": right, "locks": locks, "wrong_locks": wrong}


def private_path(out_path):
    pp = (out_path[:-5] + ".private.json") if out_path.endswith(".json") else (out_path + ".private.json")
    assert os.path.abspath(pp) != os.path.abspath(out_path)
    return pp


def main():
    out_path = sys.argv[1]
    specs = [a.split("=", 1) for a in sys.argv[2:]]
    which = os.environ.get("SETS", "calib,corpus,oog,backs,tcgar").split(",")
    res, private = {}, {}
    if os.path.exists(out_path):
        res = json.load(open(out_path))
    for label, spec in specs:
        m = load(spec)
        r = {"spec": os.path.basename(spec)}
        if isinstance(m, V2Model):
            r["calibration"] = calibrate(m)
        r["rule"] = list(m.rule)
        if "corpus" in which and os.path.exists(f"{META}/photos.json"):
            r["corpus"], private[label] = corpus(m)
        if "oog" in which:
            r["oog"] = oog(m, "oog")
        if "backs" in which:
            r["backs"] = backs(m)
        if "visions" in which and os.path.exists(f"{SETS}/visions/labels.jsonl"):
            r["visions"] = visions(m)
        if "tcgar" in which and os.path.exists(f"{SETS}/tcgar/labels.jsonl"):
            r["tcgar"] = oog(m, "tcgar")
        res[label] = r
        json.dump(res, open(out_path, "w"), indent=1)
        print(label, json.dumps({k: v for k, v in r.items() if k != "corpus"})[:1500], flush=True)
        if "corpus" in r:
            for k, v in r["corpus"].items():
                print(f"  {k:48s} n={v['n']:4d} top1 {v['top1']:4d} locks {v['locks']:4d} wrong {v['wrong_locks']} unk {v['unknown_locks']}", flush=True)
    if private:
        pp = private_path(out_path)
        kept = json.load(open(pp)) if os.path.exists(pp) else {}
        json.dump({**kept, **private}, open(pp, "w"))


if __name__ == "__main__":
    main()
