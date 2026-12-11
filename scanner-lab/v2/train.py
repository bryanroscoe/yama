"""Train a v2 whole-card art model (common.ARCHS: fast, balanced, accurate).

    python <lab>/v2/train.py RUN TIER EPOCHS [--teacher GALLERY.npy] [--init CKPT] [--pbr DIR] [--exclude EXCLUDE.json]

- Without `--teacher` (the accurate tier, the teacher): CosFace (s 30, m 0.2) against one proxy per artwork,
  re-set at the start of every epoch to the network's own embedding of each clean Scryfall picture, so the
  gallery the phone searches (gallery.py: the same network on the same pictures) is what it trained against.
- With `--teacher` (the fast and balanced tiers): CosFace against the teacher's gallery, frozen. Every tier
  then searches that one gallery, so the app can escalate from fast to accurate without another download.
- Every batch also has out-of-game cards (negatives/train.jsonl: Pokemon outside TCG-AR's sets, Lorcana,
  Flesh and Blood, playing cards, COCO clutter, the official back): their best cosine to any artwork is
  pushed under 0.35 (the rejection margin).
- Never trained on: the synthetic hold-out (common.synth_holdout) and every artwork and card name in
  `--exclude` (the real scan photos' cards; corpus.py writes it). Their rows are left out of the logits too.

Writes V2/runs/RUN/{epN.pt,log.jsonl}. GPU capped at 65% of its memory, 4 CPU threads, run it niced.
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import sys
import time

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, V2, gallery_rows, make_net, normalise, synth_holdout, warp_fast  # noqa: E402
import aug  # noqa: E402

S, M_ = 30.0, 0.2
NEG_MARGIN = 0.35


def excluded(rows, path):
    ex_ill, ex_name = set(), set()
    if path:
        ex = json.load(open(path))
        ex_ill, ex_name = set(ex.get("illustration_ids", [])), set(ex.get("names", []))
    return np.array([synth_holdout(r) or r["illustration_id"] in ex_ill or r["name"].split(" // ")[0] in ex_name for r in rows])


class Items(Dataset):
    """kind 0: quick capture of a clean card; 1: PBR frame; 2: clean read; 3: negative (label -1)."""

    def __init__(self, rows, items, pbr, negs, bgs, epoch_seed, donor_rows=None):
        self.rows, self.items, self.pbr, self.negs, self.bgs, self.seed = rows, items, pbr, negs, bgs, epoch_seed
        self.donor_rows = np.arange(len(rows), dtype=np.int64) if donor_rows is None else np.asarray(donor_rows, dtype=np.int64)
        self._bg = None

    def __len__(self):
        return len(self.items)

    def bg(self, rng):
        if self._bg is None:
            self._bg = [cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB) for p in self.bgs]
        if self._bg and rng.random() < 0.5:
            b = self._bg[int(rng.integers(len(self._bg)))]
            s = rng.uniform(0.25, 0.6)
            return cv2.resize(b, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
        return None

    def __getitem__(self, i):
        kind, ref = self.items[i]
        rng = np.random.default_rng((self.seed, i))
        try:
            if kind == 1:
                p = self.pbr[ref]
                scene = cv2.cvtColor(cv2.imread(p["path"]), cv2.COLOR_BGR2RGB)
                u8, label = aug.pbr_item(scene, p["quad"], p["sleeve_quad"], rng), p["row"]
            elif kind == 3:
                card = aug.read_rgb(self.negs[ref])
                u8, label = aug.quick_item(card, rng, self.bg(rng)), -1
            else:
                card = aug.read_rgb(self.rows[ref]["image"])
                if kind == 2:
                    u8 = aug.clean_item(card, rng)
                else:
                    donor = self.rows[int(self.donor_rows[int(rng.integers(len(self.donor_rows)))])]["image"] if len(self.donor_rows) and rng.random() < 0.2 else None
                    other = aug.read_rgb(donor) if donor is not None else None
                    u8 = aug.quick_item(card, rng, self.bg(rng), other)
                label = ref
        except Exception as e:  # a bad file: a clean read of artwork 0's neighbour keeps the batch shape
            print("item failed", kind, ref, e, flush=True)
            u8, label = np.zeros((224, 224, 3), np.uint8), -1
        return torch.from_numpy(normalise(u8)), label


class Clean(Dataset):
    def __init__(self, rows):
        self.rows = rows

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, i):
        bgr = cv2.imread(self.rows[i]["image"])
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        h, w = rgb.shape[:2]
        return torch.from_numpy(normalise(warp_fast(rgb, [[0, 0], [w, 0], [w, h], [0, h]]))), i


@torch.no_grad()
def embed_clean(net, rows, dev, bs=128, workers=6):
    net.eval()
    out = torch.zeros(len(rows), 256)
    dl = DataLoader(Clean(rows), batch_size=bs, num_workers=workers, shuffle=False)
    for x, idx in dl:
        out[idx] = net(x.to(dev, non_blocking=True)).float().cpu()
    return out


def pbr_index(root):
    out = []
    for lab in sorted(glob.glob(f"{root}/shard_*/labels.jsonl")):
        d = os.path.dirname(lab)
        if not os.path.exists(f"{d}/.done"):
            continue
        for line in open(lab):
            r = json.loads(line)
            out.append({"path": f"{d}/scene_{r['n']:05d}.jpg", "row": r["row"], "quad": r["quad"], "sleeve_quad": r["sleeve_quad"]})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("run")
    ap.add_argument("tier")
    ap.add_argument("epochs", type=int)
    ap.add_argument("--teacher")
    ap.add_argument("--init")
    ap.add_argument("--pbr", default=f"{V2}/pbr/train")
    ap.add_argument("--exclude", default=None)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--batch", type=int, default=64)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--quick-per-class", type=float, default=1.0)
    ap.add_argument("--clean-per-class", type=float, default=0.3)
    ap.add_argument("--neg-share", type=float, default=0.08)
    a = ap.parse_args()
    default_exclude = f"{V2}/corpus/meta/exclude.json"
    if a.exclude is not None:
        if not os.path.isfile(a.exclude):
            ap.error(f"exclude file not found: {a.exclude}")
        exclude = a.exclude
    else:
        exclude = default_exclude if os.path.isfile(default_exclude) else None

    torch.set_num_threads(4)
    dev = torch.device("cuda")
    torch.cuda.set_per_process_memory_fraction(0.65)
    torch.backends.cudnn.benchmark = True
    out = f"{V2}/runs/{a.run}"
    os.makedirs(out, exist_ok=True)

    rows = gallery_rows()
    ex = excluded(rows, exclude)
    train_rows = np.flatnonzero(~ex)
    hold_rows = np.flatnonzero([synth_holdout(r) for r in rows])
    pbr = [p for p in pbr_index(a.pbr) if not ex[p["row"]]]
    negs = [os.path.join(DATA, json.loads(l)["path"]) for l in open(f"{DATA}/negatives/train.jsonl") if l.strip()]
    bgs = sorted(glob.glob(f"{DATA}/backgrounds/*.jpg"))
    print(f"{len(rows)} artworks, {len(train_rows)} trained on, {int(ex.sum())} left out ({len(hold_rows)} synthetic hold-out); "
          f"{len(pbr)} PBR frames, {len(negs)} negatives", flush=True)

    net = make_net(a.tier, pretrained=a.init is None).to(dev)
    if a.init:
        net.load_state_dict(torch.load(a.init, map_location="cpu", weights_only=True)["model"])
    keep = torch.from_numpy(~ex).to(dev)

    if a.teacher:
        G = torch.from_numpy(np.load(a.teacher)).float().to(dev)
        G = F.normalize(G, dim=1)
        proxies = None
    else:
        # The teacher's class centres: each artwork's clean picture through the network itself, re-set at
        # every epoch and fixed in between (learnable ones at a higher rate drifted apart from the
        # network and training collapsed, 10 Dec 2026).
        proxies = torch.zeros(len(rows), 256, device=dev)

    params = [{"params": net.feat.parameters(), "lr": a.lr}, {"params": net.head.parameters(), "lr": a.lr * 3}]
    opt = torch.optim.AdamW(params, weight_decay=1e-4)
    base_lrs = [g["lr"] for g in opt.param_groups]

    per_epoch = int(len(train_rows) * (a.quick_per_class + a.clean_per_class)) + len(pbr)
    per_epoch = int(per_epoch / (1 - a.neg_share))
    steps_total = a.epochs * (per_epoch // a.batch)
    warm = 400
    step = 0
    log = open(f"{out}/log.jsonl", "a")
    for ep in range(a.epochs):
        rng = np.random.default_rng(1000 + ep)
        items = [(0, int(r)) for r in rng.choice(train_rows, int(len(train_rows) * a.quick_per_class), replace=False)]
        items += [(2, int(r)) for r in rng.choice(train_rows, int(len(train_rows) * a.clean_per_class), replace=False)]
        items += [(1, k) for k in range(len(pbr))]
        n_neg = int(len(items) * a.neg_share / (1 - a.neg_share))
        items += [(3, int(k)) for k in rng.integers(len(negs), size=n_neg)]
        items = [items[k] for k in rng.permutation(len(items))]
        if proxies is not None:
            t = time.time()
            with torch.no_grad():
                proxies.copy_(embed_clean(net, rows, dev).to(dev))
            print(f"ep{ep}: proxies re-set from the clean pictures in {time.time() - t:.0f}s", flush=True)
        net.train()
        dl = DataLoader(Items(rows, items, pbr, negs, bgs, 1000 + ep, donor_rows=train_rows), batch_size=a.batch, shuffle=False, num_workers=a.workers,
                        drop_last=True, persistent_workers=False, prefetch_factor=4)
        t0, agg = time.time(), {"loss": 0.0, "neg": 0.0, "acc": 0.0, "n": 0}
        for x, y in dl:
            lr_f = min(1.0, (step + 1) / warm) * 0.5 * (1 + math.cos(math.pi * min(1.0, step / max(1, steps_total))))
            for g, b in zip(opt.param_groups, base_lrs):
                g["lr"] = b * lr_f
            x, y = x.to(dev, non_blocking=True), y.to(dev, non_blocking=True)
            e = net(x)
            W = F.normalize(proxies, dim=1) if proxies is not None else G
            cos = e @ W.T
            cos = cos.masked_fill(~keep, -2.0)
            pos = y >= 0
            loss = torch.zeros((), device=dev)
            if pos.any():
                c = cos[pos]
                logits = S * (c - M_ * F.one_hot(y[pos], c.shape[1]))
                loss = F.cross_entropy(logits, y[pos])
                agg["acc"] += (c.argmax(1) == y[pos]).float().sum().item()
            neg_l = torch.zeros((), device=dev)
            if (~pos).any():
                top = cos[~pos].max(dim=1).values
                neg_l = F.softplus(S * (top - NEG_MARGIN)).mean() / S
            tot = loss + neg_l
            opt.zero_grad(set_to_none=True)
            tot.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0)
            opt.step()
            step += 1
            agg["loss"] += loss.item() * int(pos.sum())
            agg["neg"] += neg_l.item()
            agg["n"] += int(pos.sum())
            if step % 200 == 0:
                el = time.time() - t0
                print(f"ep{ep} step {step} loss {agg['loss'] / max(1, agg['n']):.3f} acc {agg['acc'] / max(1, agg['n']):.3f} "
                      f"neg {agg['neg'] / 200:.3f} {agg['n'] / el:.0f} img/s lr {lr_f:.3f}", flush=True)
                log.write(json.dumps({"ep": ep, "step": step, "loss": agg["loss"] / max(1, agg["n"]), "acc": agg["acc"] / max(1, agg["n"]),
                                      "neg": agg["neg"] / 200}) + "\n")
                log.flush()
                agg = {"loss": 0.0, "neg": 0.0, "acc": 0.0, "n": 0}
                t0 = time.time()
        torch.save({"tier": a.tier, "model": net.state_dict(), "epoch": ep}, f"{out}/ep{ep}.pt")
        print(f"ep{ep} saved", flush=True)


if __name__ == "__main__":
    main()
