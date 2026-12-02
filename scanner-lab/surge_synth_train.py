"""Fine-tune Yama's query embedder on synthetic surge foils and heavy foil glare while preserving
non-foil sleeved accuracy, against ManaVault's frozen gallery vectors (docs/scanner.md, "Surge foils").

Data mix (on-the-fly):
  - 65% existing sim.py sleeved / glare / blue-box crops (`data/crops/*.jpg`)
  - 27% three-mode synthetic surge foils (`sim.surge_foil`) on clean art crops (`data/clean_crops/*.jpg`)
  -  8% heavy traditional foil glare (`sim.heavy_foil_glare`) on clean art crops
Tall and extended frames (`frames` 2 and 3) are oversampled 3x in the foil pool so borderless and
full-art surge foils are well represented.

Loss: CosFace (s=30, m=0.16) over the frozen gallery with all evaluation card names masked out,
plus a gentle teacher cosine anchor (`anchor_w`, default 2.0) to the starting checkpoint on standard
sleeved crops so non-foil score calibration stays intact.

Run from a lab directory containing `bundle/`, `models/front.onnx`, `models/back.onnx`,
`data/train_rows.json`, `data/cards/`, `data/crops/`, and the starting checkpoint (default
`runs/art1/ep6.pt`):
  1. Extract clean 128x128 art crops once:
     python <lab>/surge_synth_train.py --extract-clean-crops
  2. Train with an explicit holdout name list (`extra_mask.json`, JSON array of card names
     covering all additional real evaluation sets beyond `data/train_rows.json`'s `test_names`):
     python <lab>/surge_synth_train.py RUN_NAME [epochs] [lr] [anchor_w] [init_ckpt] [extra_mask.json]
(yama-art-20261202: surge_v5 10 1.5e-4 2.0 runs/art1/ep6.pt <477-card holdout>, epoch 6)
"""
import glob
import json
import os
import sys
import time
from pathlib import Path

os.environ.setdefault("TMPDIR", "/tmp")

import cv2
import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn.functional as F
from onnx import numpy_helper
from torch.utils.data import DataLoader, Dataset

from model import load_bundle_embedder
from sim import heavy_foil_glare, surge_foil

MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def extract_clean_crops(cards_dir=Path("data/cards"), out_dir=Path("data/clean_crops")):
    """Extract each training card's clean 128x128 art crop via `models/front.onnx`."""
    init_t = {t.name: numpy_helper.to_array(t) for t in onnx.load("bundle/search.onnx").graph.initializer}
    frames = init_t["frames"].reshape(-1).astype(int)
    front = ort.InferenceSession("models/front.onnx", providers=["CPUExecutionProvider"])
    out_dir.mkdir(parents=True, exist_ok=True)
    card_files = sorted(cards_dir.glob("*.jpg"))
    if not card_files:
        raise SystemExit(f"No card images found in {cards_dir}")
    written = 0
    for path in card_files:
        row = int(path.stem)
        dst = out_dir / f"{row}.jpg"
        if dst.exists():
            continue
        bgr = cv2.imread(str(path))
        if bgr is None:
            continue
        h, w = bgr.shape[:2]
        rgba = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGBA)
        quad = np.array([[0, 0], [w, 0], [w, h], [0, h]], dtype=np.float32)
        crops = front.run(None, {"scene": rgba, "quad": quad})[0]
        crop = crops[frames[row]].transpose(1, 2, 0) * STD + MEAN
        u8 = np.clip(crop * 255.0, 0, 255).astype(np.uint8)
        cv2.imwrite(str(dst), cv2.cvtColor(u8, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])
        written += 1
        if written % 2000 == 0:
            print(f"extracted {written} clean crops...", flush=True)
    print(f"clean_crops ready in {out_dir} ({written} newly written)", flush=True)


def jitter_perspective(img, rng, max_px=1.8):
    h, w = img.shape[:2]
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    dst = src + rng.normal(0, max_px * 0.45, (4, 2)).astype(np.float32)
    m = cv2.getPerspectiveTransform(src, dst)
    return cv2.warpPerspective(img, m, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def blur_and_jpeg(rgb01, rng):
    img = np.clip(rgb01, 0, 1)
    if rng.random() < 0.45:
        img = cv2.GaussianBlur(img, (0, 0), rng.uniform(0.3, 0.85))
    u8 = (np.clip(img, 0, 1) * 255).astype(np.uint8)
    if rng.random() < 0.75:
        _, enc = cv2.imencode(".jpg", cv2.cvtColor(u8, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, int(rng.uniform(58, 94))])
        u8 = cv2.cvtColor(cv2.imdecode(enc, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)
    return u8.astype(np.float32) / 255.0


class SurgeSynthDataset(Dataset):
    def __init__(self, sim_items, foil_pool, p_sim=0.65, p_surge=0.27, epoch_len=56000, seed=7, epoch=0):
        self.sim_items = sim_items
        self.foil_pool = foil_pool
        self.p_sim = p_sim
        self.p_surge = p_surge
        self.epoch_len = epoch_len
        self.seed = seed
        self.epoch = epoch

    def __len__(self):
        return self.epoch_len

    def __getitem__(self, idx):
        rng = np.random.default_rng((self.seed, self.epoch, idx))
        u = rng.random()
        if u < self.p_sim:
            f, row = self.sim_items[int(rng.integers(len(self.sim_items)))]
            img = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
            img = np.clip((img - 0.5) * rng.uniform(0.86, 1.14) + 0.5 + rng.uniform(-0.05, 0.05), 0, 1)
            if rng.random() < 0.25:
                h, w = img.shape[:2]
                eh, ew = int(h * rng.uniform(0.1, 0.32)), int(w * rng.uniform(0.1, 0.32))
                y, x = rng.integers(0, h - eh), rng.integers(0, w - ew)
                img[y:y + eh, x:x + ew] = rng.uniform(0, 1, 3) if rng.random() < 0.5 else 1.0
            is_sim = 1
        elif u < self.p_sim + self.p_surge:
            f, row = self.foil_pool[int(rng.integers(len(self.foil_pool)))]
            img = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
            img = blur_and_jpeg(surge_foil(rng, jitter_perspective(img, rng)), rng)
            is_sim = 0
        else:
            f, row = self.foil_pool[int(rng.integers(len(self.foil_pool)))]
            img = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
            img = blur_and_jpeg(heavy_foil_glare(rng, jitter_perspective(img, rng)), rng)
            is_sim = 0

        img = (img - MEAN) / STD
        return torch.from_numpy(img.transpose(2, 0, 1).copy()), row, is_sim


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--extract-clean-crops":
        extract_clean_crops()
        return

    run_name = sys.argv[1] if len(sys.argv) > 1 else "surge_synth"
    epochs = int(sys.argv[2]) if len(sys.argv) > 2 else 10
    lr = float(sys.argv[3]) if len(sys.argv) > 3 else 1.5e-4
    anchor_w = float(sys.argv[4]) if len(sys.argv) > 4 else 2.0
    init_ckpt = Path(sys.argv[5]) if len(sys.argv) > 5 else Path("runs/art1/ep6.pt")
    extra_mask = Path(sys.argv[6]) if len(sys.argv) > 6 else None

    if extra_mask is not None and not extra_mask.is_file():
        raise SystemExit(f"Holdout mask file not found: {extra_mask}")

    run_dir = Path("runs") / run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    dev = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    run_seed = 7
    torch.manual_seed(run_seed)

    meta = json.loads(Path("data/train_rows.json").read_text())
    masked_names = {n.split(" // ")[0] for n in meta["test_names"]}
    if extra_mask is not None:
        raw_extra = json.loads(extra_mask.read_text())
        if not isinstance(raw_extra, list) or not all(isinstance(x, str) for x in raw_extra):
            raise SystemExit(f"Holdout mask file must be a JSON array of card name strings: {extra_mask}")
        masked_names |= {n.split(" // ")[0] for n in raw_extra}

    arts = json.loads(Path("bundle/arts.slim.json").read_text())
    cols = arts["columns"]
    gal_names = [r[cols.index("name")].split(" // ")[0] for r in arts["rows"]]
    init_t = {t.name: numpy_helper.to_array(t) for t in onnx.load("bundle/search.onnx").graph.initializer}
    gal = init_t["gallery"].astype(np.float32)
    frames = init_t["frames"].reshape(-1).astype(int)

    masked = np.array([nm in masked_names for nm in gal_names])
    print(f"Run {run_name} (init={init_ckpt}, ep={epochs}, lr={lr}, anchor_w={anchor_w}): masking {len(masked_names)} names ({masked.sum()} rows)", flush=True)

    sim_items = []
    for f in sorted(glob.glob("data/crops/*.jpg")):
        row = int(os.path.basename(f).split("_")[0])
        if not masked[row]:
            sim_items.append((f, row))

    foil_pool = []
    for f in sorted(glob.glob("data/clean_crops/*.jpg")):
        row = int(os.path.basename(f)[:-4])
        if not masked[row]:
            foil_pool.append((f, row))
            if frames[row] in (2, 3):
                foil_pool.append((f, row))
                foil_pool.append((f, row))

    if not sim_items or not foil_pool:
        raise SystemExit("Missing training crops in data/crops/ or data/clean_crops/ (run --extract-clean-crops first)")

    leaked_sim = sum(1 for _, row in sim_items if gal_names[row] in masked_names)
    leaked_foil = sum(1 for _, row in foil_pool if gal_names[row] in masked_names)
    if leaked_sim or leaked_foil:
        raise SystemExit(f"Holdout verification failed: leaked_sim={leaked_sim}, leaked_foil={leaked_foil}")
    print(f"Verified zero holdout overlap: {len(sim_items)} sim crops, {len(foil_pool)} foil pool entries", flush=True)

    g = torch.from_numpy(gal).to(dev)
    mask_bias = torch.zeros(len(gal), device=dev)
    mask_bias[torch.from_numpy(masked)] = -1e4

    teacher = load_bundle_embedder("models/back.onnx")
    teacher.load_state_dict(torch.load(init_ckpt, map_location="cpu", weights_only=True))
    teacher.to(dev).eval()
    for p in teacher.parameters():
        p.requires_grad_(False)

    model = load_bundle_embedder("models/back.onnx")
    model.load_state_dict(torch.load(init_ckpt, map_location="cpu", weights_only=True))
    model.to(dev)

    batch, scale, margin, epoch_len = 256, 30.0, 0.16, 56000
    steps_per_epoch = epoch_len // batch
    steps = epochs * steps_per_epoch
    warm = min(250, steps // 10)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.LambdaLR(
        opt, lambda s: min(1.0, (s + 1) / warm) * 0.5 * (1.0 + np.cos(np.pi * min(s, steps) / steps))
    )

    step = 0
    t0 = time.time()
    for ep in range(epochs):
        ds = SurgeSynthDataset(sim_items, foil_pool, p_sim=0.65, p_surge=0.27, epoch_len=epoch_len, seed=run_seed, epoch=ep)
        dl = DataLoader(ds, batch_size=batch, shuffle=False, num_workers=4, drop_last=True)
        model.train()
        tot, n = 0.0, 0
        for x, row, is_sim in dl:
            x = x.to(dev, non_blocking=True)
            row = row.to(dev)
            is_sim = is_sim.to(dev).float()

            e = model(x)
            cos = e @ g.T
            logits = scale * (cos - margin * F.one_hot(row, len(gal))) + mask_bias
            loss_cf = F.cross_entropy(logits, row)

            with torch.no_grad():
                e_t = teacher(x)
            cos_t = (e * e_t).sum(dim=1)
            loss_anchor = ((1.0 - cos_t) * is_sim).sum() / (is_sim.sum() + 1e-6)

            loss = loss_cf + anchor_w * loss_anchor
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            sched.step()
            step += 1
            tot += loss.item()
            n += 1
            if step % 110 == 0:
                print(
                    f"ep {ep} step {step}/{steps} loss {tot / n:.3f} cf={loss_cf.item():.3f} anc={loss_anchor.item():.4f} lr {sched.get_last_lr()[0]:.2e} {(time.time() - t0) / step:.2f}s/step",
                    flush=True,
                )
        torch.save(model.cpu().state_dict(), run_dir / f"ep{ep}.pt")
        model.to(dev)
        print(f"epoch {ep} done, loss {tot / max(n, 1):.3f}", flush=True)
    print(f"Finished {run_name} in {(time.time() - t0) / 60:.1f} min", flush=True)


if __name__ == "__main__":
    main()
