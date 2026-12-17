# Scanner lab: Yama's query embedder

These scripts made `yama-art-20261118.onnx`, the model phones run in place of the ManaVault bundle's
`embed.onnx` to match a card's art (docs/scanner.md, "Yama's query embedder"). They are here so the
model can be made again, checked, or trained further. Nothing in CI runs them except
`test_scanner_lab.py`, which needs no packages. The printing look model's scripts (`look_*.py`) are
described in [LOOK.md](LOOK.md).

- **What the model is:** the bundle's `embed.onnx` with its embedding half (MobileNetV3-Small, a
  576 → 128 head) fine-tuned on simulated sleeved, glare and blue-box phone captures, against the
  bundle's frozen gallery vectors. The front half (the warp and the 17 frame cuts) is the bundle's
  graph, byte for byte. So `search.onnx`, `arts.json` and the server's art supplement don't change.
- **Licence:** the model is derived from ManaVault's MPL-2.0 weights
  (<https://github.com/cfbender/manavault>), so the model file is MPL-2.0. These scripts are part of
  Yama ([LICENSE](../LICENSE)).
- **Where it is:** the release `scanner-art-20261118` of this repository. `server/src/scan.rs`
  (`QUERY_MODEL`) pins its URL, size and SHA-256.

## Layout

Run every script from a work directory **outside the repository**: `python <lab>/train.py …`, where
`<lab>` is this folder. They read and write there:

| Path | What | Size (Nov 2026) |
|---|---|---|
| `bundle/` | the pinned ManaVault bundle (or `SCANNER_BUNDLE_DIR`) | 39 MB |
| `models/` | `front.onnx` and `back.onnx` (`split.py`), exported models | 10 MB each |
| `data/train_rows.json` | the gallery rows picked for training (`pick_train.py`) | 0.2 MB |
| `data/cards/` | Scryfall `normal` images of those cards (`download.py`) | 2.5 GB |
| `data/crops/` | simulated captures cut to 128 × 128 crops (`gen.py`) | 0.5 GB |
| `data/corpus/` | the shared scan photos with their crops and manifest, pulled by `corpus_pull.sh` (people's data, mode 700) | about 0.3 to 0.5 MB a photo |
| `data/real_crops.npz` | the real photos' crops, cached by `evalreal.py` (people's data) | 200 MB |
| `runs/<run>/epN.pt` | a checkpoint per epoch (`train.py`) | 4 MB each |
| `out/` | `realeval.py`'s per-photo scores | small |
| `speed/frames/` | the speed bench's frames, made from Scryfall images (`speed_frames.py`) | 100 MB |

Card images are Scryfall's, fetched for training and never published: delete `data/cards/`,
`data/crops/` and `speed/frames/` when you're done.

## Inputs

- **The bundle.** A server that has opened the scanner keeps it in `data/scan-bundle/<version>/`
  (`manifest.json`, `embed.onnx`, `search.onnx`, `arts.slim.json`); copy that folder to `bundle/`.
  ManaVault's release page has the same files (`arts.json` there; the server's `slim_arts` makes the
  slim one). The model fits only bundles whose `manifest.json` names the recogniser checkpoint
  `retrain-20261026T052522727512Z` (`recogniser.sha256` `eb655846…`): a bundle from a newer
  checkpoint needs the model trained again from its own `embed.onnx`.
- **Real scan photos** (`SCANNER_REAL_DIR`, default `data/own`): `<id>.jpg` and `manifest.jsonl`,
  as `yama-server scan-samples-export DIR --owner <your user id>` writes them on a server where you
  scanned with "Save scan photos" on (docs/scanner.md, "Scan photos"). Use your own: they are
  people's photos, and stay out of the repository and anything public. Every card name in them is
  held out of training, so they are a fair test.
- **The scan photo corpus** (since 22 Nov 2026; docs/scanner.md, "Scan photos of every card named"):
  every card the scanner names keeps a photo, `<id>.jpg`, with three full-resolution crops of the card,
  `<id>.symbol.jpg`, `<id>.strip.jpg` and `<id>.card.jpg` (the whole card, at most 1,100 px tall). On
  Yama's own server, from a work directory outside the repository:

  ```sh
  sh <lab>/corpus_pull.sh                      # into data/corpus (or --dest DIR, or SCANNER_CORPUS_DIR)
  export SCANNER_REAL_DIR=data/corpus           # the scripts above read it like data/own
  ```

  It runs `yama-server scan-samples-export` on the server over ssh (the address comes from
  `deploy/target.sh`, so `~/.config/yama/deploy.env`), copies the result here and removes the
  server's copy; `corpus_merge.py` checks every file the manifest lists came, keeps `manifest.jsonl`
  one line per photo, its newest, and removes the photos the server no longer shares (their owner
  deleted them or the account, or the caps pushed them out: the export's `shared_ids.txt`). The first
  pull takes everything; each later one only what was made or relabelled since the last (`--since
  DATE` or `--all` to choose). The folder is made mode 700 and the script refuses one inside a git
  checkout. Each manifest line has the photo's `kind` (`added`, `corrected`, `wrong`, `unconfirmed`),
  the person's label and the scanner's guess, its `score`, `lead`, best matches (`scores`) and the
  `rule` that named it, the camera (`source`) and the scan's `mode`, and each crop's file and size.
  An `unconfirmed` photo has no answer from a person (the card was let go without filing): its guess
  is the scanner's, so treat it as unlabelled or pseudo-labelled, never as an evaluation's truth;
  `realeval.py`, `look_crops.py` and `look_groups.py` read only labelled photos already.
- **A copy of Yama's database** (`YAMA_DB`): to look up each photo's artwork. Opened read-only and
  immutable. Your own server's `data/yama.db`, copied while it's stopped, does; it holds people's
  data too, so keep it outside the repository and delete it when done.

## Making the model again

```sh
python3.12 -m venv .venv && .venv/bin/pip install -r <lab>/requirements.txt
export SCANNER_REAL_DIR=… YAMA_DB=…          # see Inputs
.venv/bin/python <lab>/split.py              # models/front.onnx, models/back.onnx from bundle/embed.onnx
.venv/bin/python <lab>/pick_train.py         # data/train_rows.json: 24,000 rows in common frames, test names held out
PYTHON=.venv/bin/python sh <lab>/gen_loop.sh # download.py into data/cards/ (~8 requests a second, about 50
                                             # minutes) and gen.py's crops into data/crops/ (K=2) alongside
.venv/bin/python <lab>/train.py art1 8 2e-4  # runs/art1/ep0..7.pt, with the held-out and real-photo scores per epoch
.venv/bin/python <lab>/sweep.py runs/art1    # the lock-rule safety table for the bundle's model and each epoch
.venv/bin/python <lab>/export.py runs/art1/ep6.pt models/yama-art-YYYYMMDD.onnx
```

- `sim.py` renders the captures (`render(card, rng, level)`; roughness drawn from U(0.2, 2.0) by
  `gen.py`): sleeves (75%, matte with a mesh or stipple sparkle and haze, or glossy blobs, with a
  coloured edge), foil sheen, a blue box with cards behind, a table, a mat, paper or a hand, colour
  casts, exposure, defocus, motion blur, noise, sharpening, JPEG and the browser's downscale to a
  640 px short side; the quad is the card's corners with the detector's error, or the sleeve's edge.
- `train.py`: CosFace (scale 30, margin 0.15) of each crop's embedding against all 52,350 gallery
  vectors, with the 990 rows of the real photos' card names masked; AdamW, lr 2e-4, weight decay
  1e-4, batch 256, cosine schedule after a 300-step warm-up, light brightness and contrast jitter and
  a random occluding patch. Cards whose id's md5 % 25 is 0 (1,874 crops) are held out. About six
  minutes on an M3 Pro's GPU (MPS).
- **Pick the checkpoint by the sweep**, not the loss: the lead rule (top ≥ 0.65 and ≥ 0.10 ahead of
  any other card) should lock more real photos with none wrong, and lock fewer unknown cards (the
  right card's name hidden from the gallery). Epochs 4, 6 and 7 were close; 6 shipped. `sweep.py`'s
  simulated half scores one crop per card (its own frame's cut) against every row, which is quick
  but leaves out wrong matches through other frames' cuts; its real-photo half uses all 17 cuts.
  Check the exported file with `fullsweep.py bundle/embed.onnx models/<name>.onnx`, which renders
  the held-out captures again and scores them as the phone does (several minutes on 6 cores).
- `calib.py LEVEL N [SLEEVE_P]` scores held-out simulated captures at one roughness (`EMBED=` another
  model); `realeval.py DATA_DIR` scores the bundle's model on the real photos with preprocessing
  variants.
- Then: publish the file as a release asset (not marked latest: the Android app's updater reads the
  `android-app` release by its tag), pin it in `server/src/scan.rs` (`MODELS`: an option with its URL, size and SHA-256 and the recogniser it was trained against),
  and run the recognizer eval with `SCANNER_EMBED` (docs/scanner.md).

**Checked 18 Nov 2026** (these copies of the scripts, the versions in `requirements.txt`, the
training run's own data and checkpoints, which aren't published): `split.py` gives the
`front.onnx` and `back.onnx` the run used, byte for byte; `export.py runs/art1/ep6.pt` gives
`yama-art-20261118.onnx` byte for byte (sha256 `52420d90…`); and `sweep.py runs/art1 bundle ep6.pt`
prints the same table as the run did for both. Training itself wasn't run again. `fullsweep.py` on
the bundle's `embed.onnx` and the exported file gave the whole-capture table in docs/scanner.md.

## Speed

`speed/drive.mjs` times the scanner's art recognizer in Chrome: it bundles `web/src/scanner/recognizer.ts`,
serves a bench page cross-origin isolated (so WASM may use threads), runs every frame through
`createRecognizer` as the art worker does, and prints each graph's median time per configuration
(docs/scanner.md, "Speed"). It needs the repository's `npm ci` (playwright-core, rolldown, onnxruntime-web)
(`rolldown` comes with Vite) and an installed Google Chrome. From the bundle it reads `detector.onnx`, `search.onnx`,
`arts.slim.json` and `manifest.json`; `--embed` is the art model to time.

```sh
.venv/bin/python <lab>/speed_frames.py 40    # speed/frames/: 160 frames of 40 held-out cards (needs data/cards/)
node <repo>/scanner-lab/speed/drive.mjs --bundle bundle --embed models/yama-art-20261118.onnx \
  --frames speed/frames --out out/speed.json \
  "ep=wasm&threads=1" "ep=wasm&threads=4" "build=ort.webgpu.min.mjs&ep=webgpu" "build=ort.jspi.min.mjs&ep=webgpu"
```

A configuration is the page's query: `build` (an `onnxruntime-web/dist` bundle, default `ort.all.min.mjs`),
`ep` (`wasm` or `webgpu`), `threads`, `detector=wasm` (or `embed=`, `search=`) to keep one graph on WASM,
`embedFile=/bundle/embed.onnx` for the bundle's own embedder, `n` to run fewer frames. `HEADED=1` shows the
browser. The frames are made from Scryfall images, so like `data/cards/` they stay out of the repository.

## Two cuts first (`yama-art-20261118-cascade.onnx`)

`cascade.py` adds an int64 `cuts` input to an art model: only the named frame cuts go through the
network, and the output keeps all 17 rows (zeros for the rest). `recognizer.ts` embeds the modern and old
cuts first and the others only when those don't settle the frame (docs/scanner.md, "Faster options").
`cuts` is a required input (onnxruntime-web won't take a feed for an initializer), so only an app that
knows it loads this file. `cascade.py models/yama-art-20261118.onnx models/yama-art-20261118-cascade.onnx`
gives the published file byte for byte (sha256 `103b3d9a…`); with all 17 cuts fed it gives the original's
output exactly.

## Yama's card finder (`yama-corners-20261120.onnx`)

A corner detector with the bundle detector's input and outputs, one view a window (docs/scanner.md,
"Faster options"). From the work directory, with `data/cards/` (README "Layout"):

```sh
for i in 0 1 2 3 4 5; do                       # general windows, 2 a render (labels every 250 renders; the
                                               # shipped model's run was stopped at 20,172 from ~10,500)
  .venv/bin/python <lab>/corners_gen.py data/corners/train $((i*4000)) 4000 $((100+i)) & done; wait
SPLIT=val .venv/bin/python <lab>/corners_gen.py data/corners/val 0 1000 999      # held-out cards
for i in 0 1 2 3; do                           # tight photos of the card, windowed as the scanner does
  MODE=photo .venv/bin/python <lab>/corners_gen.py data/corners/train_photo $((100000+i*1000)) 1000 $((300+i)) & done; wait
.venv/bin/python <lab>/corners_train.py c1 18 2e-3                                  # runs/c1/epN.pt
ROOTS=train,train_photo .venv/bin/python <lab>/corners_train.py c2 8 1e-3 runs/c1/ep8.pt
.venv/bin/python <lab>/corners_export.py runs/c2/ep5.pt models/yama-corners-20261120.onnx
EMBED=models/yama-art-20261118.onnx .venv/bin/python <lab>/corners_eval.py bundle models/yama-corners-20261120.onnx
```

- `corners_gen.py` renders with `sim.py` (its `room` range and the true corners in `meta["card_quad"]`; the
  defaults draw what the art model was trained on, byte for byte) and cuts the recognizer's 256 px windows:
  coarse ones with the card at 28 to 98% of the side, fine ones near 60%, any rotation, 0 to 2 fingers or a
  thumb (skin tones, shading, a nail), a second card half in view (10%), empty windows (8%). Labels are the
  card's corners as printed, top-left first, covered or not.
- `corners_train.py`: MobileNetV3-Small from torchvision's ImageNet weights, a small FPN to a 64 × 64 grid,
  per corner a softmax over the cells of (cell centre + offset), so a covered corner is voted for by the
  edges around it; a presence head on the pooled features. Loss: L1 on the corners (over the window) +
  0.2 × cross-entropy to a Gaussian at each corner + 0.3 × presence. AdamW, batch 96, random quarter turns.
  The first run (18 epochs) stopped after epoch 9 (`ep8.pt`, 2.0% median corner error on held-out windows);
  the second fine-tuned it with the tight photos; its `ep5.pt` shipped (1.4%). About 50 minutes in all on an
  M3 Pro's GPU. **Don't edit it while it trains**: macOS DataLoader workers import it afresh.
- `corners_eval.py` runs `identify()`'s coarse and fine passes (ported) with each detector, then the art
  model and the lead rule, on the held-out windows, simulated frames with and without fingers, and the real
  photos. `corners_export.py runs/c2/ep5.pt` gives the published file byte for byte (sha256 `18f9d6aa…`).
- Inputs and outputs: `window` uint8 256 × 256 × 4 → `quad` 4 × 2, `up` 2 (`[0, -4p]`, so the recognizer's
  vote is the presence probability p), `centre` 2, `short` (the bundle's formula). Its licence: Yama's own
  model; torchvision's code is BSD-3-Clause, and the ImageNet starting weights and Scryfall training images
  are the usual grey areas (docs/scanner.md, "Licences").

## The card finder on piles (`yama-corners-20261124.onnx`)

Bryan, 24 Nov 2026: cards tossed onto a pile, one on top of the last, weren't found or outlined well
(docs/scanner.md, "Cards on a pile, and their borders"). The 20 Nov finder never saw a pile in training: each
corner is a softmax vote over the window's cells, and the corners of the cards underneath pull the vote off
the top card. This finder is the 20 Nov one fine-tuned with piles added; same graph, inputs and outputs.

```sh
for i in 0 1 2 3 4; do                         # the card tossed onto 0 to 8 others (pile.py), 2 windows a render
  MODE=pile .venv/bin/python <lab>/corners_gen.py data/corners/pile $((200000+i*2000)) 2000 $((700+i)) & done; wait
MODE=pile SPLIT=val .venv/bin/python <lab>/corners_gen.py data/corners/pile_val 300000 400 799   # held-out cards
ROOTS=train,train_photo,pile VALS=val,pile_val .venv/bin/python <lab>/corners_train.py p1 6 1e-3 runs/c2/ep5.pt
# Cards with strong lines inside their frame (Sagas, Classes, Cases, split, adventure and flip cards: 373 Scryfall
# 'normal' fronts, one per artwork; the half with md5 % 2 == 0 held out), alone, tight and on piles
python3 <lab>/fetch_frames.py frames_cards                                       # frames_cards/ and frames_cards.json
export TOP_CARDS='frames_cards/*.jpg' HOLD_MOD=2
for i in 0 1 2; do .venv/bin/python <lab>/corners_gen.py data/corners/frames $((400000+i*500)) 500 $((900+i)) & done
for i in 0 1; do MODE=photo .venv/bin/python <lab>/corners_gen.py data/corners/frames_photo $((410000+i*500)) 500 $((910+i)) & done
for i in 0 1 2; do MODE=pile .venv/bin/python <lab>/corners_gen.py data/corners/frames_pile $((420000+i*500)) 500 $((920+i)) & done; wait
SPLIT=val CHUNK=150 .venv/bin/python <lab>/corners_gen.py data/corners/frames_val 500000 150 990
SPLIT=val CHUNK=150 MODE=pile .venv/bin/python <lab>/corners_gen.py data/corners/frames_val 500150 150 991
unset TOP_CARDS HOLD_MOD
ROOTS=train,train_photo,pile,frames,frames_photo,frames_pile VALS=val,pile_val,frames_val \
  .venv/bin/python <lab>/corners_train.py p2 4 5e-4 runs/p1/ep5.pt
.venv/bin/python <lab>/corners_export.py runs/p2/ep3.pt models/yama-corners-20261124.onnx
EMBED=models/yama-art-20261118.onnx .venv/bin/python <lab>/pile_eval.py out/piles.json bundle \
  models/yama-corners-20261120.onnx models/yama-corners-20261124.onnx              # 300 held-out cards, 2 piles each
.venv/bin/python <lab>/frames_eval.py frames_cards models/yama-corners-20261120.onnx models/yama-corners-20261124.onnx
```

The first run (`p1`, piles added) fixed piles but made a single Saga, Class or Case worse: the strong vertical
lines inside their frames pulled a corner in, as another card's edge on a pile would. The second (`p2`) adds
those layouts, alone and on piles; its `ep3.pt` shipped (docs/scanner.md has the numbers).

- `pile.py` draws the scene at sim.py's working scale: a table, mat, paper or playmat; 0 to 8 cards under the
  top one (`UNDER`), each offset from it by up to 55% of its size and turned (mostly within 10°, sometimes 40°
  or a quarter turn), sleeved like the top card 60% of the time (a grey sleeve's shade drawn afresh for each
  card), face down 8% of the time, each casting a soft
  shadow; then the top card (sim.py's `card_unit`: sleeve, foil, glare) and a small camera tilt, and sim.py's
  light and optics (`capture`), to the recognizer's 640 × 1138 frame. Every card underneath overlaps the top
  one, so the top card is the only card nothing covers and the label is never ambiguous (it may still run off the
  frame's edge: it is up to 0.72 of the frame's height, turned). The cards under
  it are drawn at half resolution: they're mostly covered, and it keeps a render near a second.
- sim.py's `render` is split into `card_unit` and `capture` with its random draws in the same order: it draws
  exactly what it did, byte for byte (checked on 36 renders), so the earlier training sets and evaluations
  are unchanged.
- `corners_gen.py` with `MODE=pile` cuts the same coarse and fine windows (and fingers, and a stray card at the
  edge) from a pile scene; other modes draw as before.
- `corners_train.py` takes `VALS` (folders to validate on, each reported) so a run shows the single-card
  windows and the pile windows side by side.
- `fetch_frames.py` and `frames_eval.py`: the inner-frame layouts' cards, and the outline's error on the held-out
  half by layout, alone and on two others.
- `pile_eval.py` runs identify()'s passes (corners_eval.py's port) on held-out cards on piles: whether a card
  is found, the outline's error against the top card, its kind as cardShape.ts judges it, and the art read
  and lead rule at those corners, by how many cards lie underneath.

## The printing look's parity check

`look_parity.py MODEL OUT.json` runs a printing look model (`yama-look-v0.onnx` or `-v1`,
docs/scanner.md, "The printing look") on two synthetic scenes in Python's onnxruntime and writes
the outputs the repository's parity test compares with, one file per model
(`web/src/scanner/eval/look-parity-v0.json`, `-v1.json`; checked 20 Nov 2026: it remakes both
byte for byte with onnxruntime 1.32). The look models' training scripts and their guide
are [LOOK.md](LOOK.md)'s; the real-photo replay's inputs stay in the lab: they are people's data.

## The finish mark on saved strips

`mark/` reads the star or dot on each saved strip by its shape and by its text, where the photos
are, and gives `foil_eval.py` labels from the card itself ([mark/README.md](mark/README.md)).

## Foil by its sheen on real photos

`foil_eval.py` measures each scan photo's text box as `web/src/scanner/foil.ts` does (spread and
hues; `test_foil_eval.py` checks the port against `foil.test.ts`'s frames) and scores the photos'
finishes under the rule before 3 Dec 2026 and the shipped one, overall, by the corpus name split
and by label source. Labels are a JSON object keyed by photo id, `{ "finish": "foil" | "nonfoil",
"source": "..." }`: a finish a person checked, or the collection's where the owner holds that
printing in one finish only. Keep labels, printings and `--out` private, with the corpus.

```sh
python <lab>/foil_eval.py --corpus data/corpus --labels labels.json --printings printings.json
```

## Surge foil real-photo training

`corpus_dataset.py` records a copy's finish subtype separately from its printing's promo tag.
A printing tagged `surgefoil` may come in both nonfoil and foil: the tag alone never labels a
photographed copy. An explicit, sourced label applies to **one photo id**, not every copy of its
printing. Without per-photo evidence, physical copy finishes stay `unknown`, even for foil-only
catalog entries: a scan may be a printed proxy. Available catalog finishes are recorded separately. Etched stays distinct. Only accepted or corrected card labels with a known
printing and artwork enter the dataset; unconfirmed guesses and wrong examples are excluded.

`surge_train.py` fine-tunes the art embedder from an existing checkpoint on those real camera
photos. Run it in a new private work directory, with `models/front.onnx` and `models/back.onnx`
from the compatible existing lab. Reuse its Python environment and bundle; don't copy its
training image folders. Inputs are the corpus export, a JSON array of public printing metadata
(`scryfall_id`, `name`, `illustration_id`, `finishes`, `promo_types`), and the current public art
supplement. No account database is needed. Optional evidence is a JSON object keyed by photo id,
each value `{ "finish": "foil", "source": "who checked which photo, when and against what" }`.
Receipts can corroborate a pictured copy; they are never training imagery.

```sh
python <lab>/surge_train.py --corpus data/corpus --printings printings.json \
  --bundle <existing-bundle> --supplement supplement.json --initial <existing-checkpoint> \
  --evidence evidence.json --epochs 3
```

The SHA-256 of the normalized front card name assigns all its printings and repeated frames to
train (60%), validation (20%) or test (20%). The fixed three epochs and learning rate are chosen
before looking at the held-out results. The initial model selects a target frame only within the
labelled artwork. The gallery stays frozen, including newer artworks from the supplement.
`curated.json` preserves the labels, source, photo id, time and split; `report.json` records the
initial and candidate hashes and per-photo before/after outcomes, including wrong frame eligibility and
unknown-card frame eligibility (the correct name removed). `candidate.pt` is a research checkpoint, not an
installed model. Keep all three private: reports contain scan ids and card names.

This replay uses the saved card corners and all 17 frame cuts. It does not measure card finding,
streaming hold behavior, OCR, printing selection, or the native two-cut cascade's latency. A
candidate needs an exported-model parity check, no safety/control regressions, a larger independent
surge evaluation and device replay before promotion. The finish labels are evaluation strata;
this script trains art recognition, not a visual surge-versus-regular classifier.

## Synthetic surge foil art training (`yama-art-20261202.onnx`)

`surge_synth_train.py` fine-tunes `yama-art-20261118` against the frozen gallery using 65% existing
`sim.py` sleeved/glare crops (`data/crops/`), 27% three-mode synthetic surge foils (`sim.surge_foil`
on clean `front.onnx` crops in `data/clean_crops/`), and 8% heavy traditional foil glare
(`sim.heavy_foil_glare`), oversampling tall/extended frames 3× in the foil pool. It uses pure
CosFace (`s=30, m=0.16`) with all evaluation card names masked out, plus a teacher cosine anchor
(`anchor_w=2.0`) to the starting checkpoint on standard sleeved crops so non-foil score calibration
holds.

To build `data/clean_crops/` from `data/cards/` and `models/front.onnx`, run `--extract-clean-crops`
first. Pass an explicit `extra_mask.json` (a JSON array of card names across all additional real
evaluation sets beyond `data/train_rows.json`'s `test_names`) so every held-out evaluation card is
masked from both training pools and CosFace logits (the script fails if a supplied mask path is
missing and verifies zero overlap before training; the shipped 2 Dec run masked 477 front card names
/ 3,439 gallery rows):

```sh
.venv/bin/python <lab>/surge_synth_train.py --extract-clean-crops
.venv/bin/python <lab>/surge_synth_train.py surge_v5 10 1.5e-4 2.0 runs/art1/ep6.pt data/eval_holdout_names.json
.venv/bin/python <lab>/export.py runs/surge_v5/ep6.pt models/yama-art-20261202.onnx
.venv/bin/python <lab>/cascade.py models/yama-art-20261202.onnx models/yama-art-20261202-cascade.onnx
```

Sampling is seeded per `(seed, epoch, index)` for reproducible reruns, while exact SHA-256
reproducibility of the shipped ONNX files is from the published `yama-art-20261202.pt` checkpoint
via `export.py` and `cascade.py`.

**Checked 2 Dec 2026:** `export.py` matched PyTorch within `5.81e-07` (`sha256` `a8bd75db…`), and
`cascade.py` matched the full ONNX graph with `0.0` max diff (`sha256` `a9545c3f…`). Both files
and the checkpoint (`yama-art-20261202.pt`, `sha256` `5244273c…`) are attached to GitHub release
`scanner-art-20261202` (MPL-2.0); full held-out numbers are in [docs/scanner.md](../docs/scanner.md#surge-foils-2026-12-02).

## Physically based captures (`pbr/`)

A second simulator beside `sim.py`, in PyTorch so it renders batches on a GPU (CUDA or MPS) or the CPU
and feeds a training loop directly. Where `sim.py` paints effects onto a flat card, `pbr/` traces the
camera's rays into a card in 3D (pitch, yaw, roll, field of view, distance, a foil's curl or a saddle),
lights it from a room (procedural offices, homes, studios, desk lamps and dim rooms, or an `.hdr`/`.exr`
HDRI) and shades what it is made of:

- **Sleeves** as two layers: a clear front with Schlick Fresnel (IOR 1.49) reflecting the room, the phone's
  dark reflection and its lamps; a glossy front's crisp glare, or a matte front's embossed diamond mesh and
  stipple (haze, a milky veil over dark art, sparkle on its bumps); the coloured back around the card.
- **Foils**: `traditional` (metal under the ink and a diffraction rainbow by the grating equation),
  `surge` (corrugated diagonal ridges at 30-62°, wavy along their length, with a chirped grating, flattened
  ink and micro-grain: streaks of hotspots as on the 1 and 9 Dec scans), `etched` (matte darker metal with
  glitter), `galaxy` (mirror pockets) and `textured` (grooves and an emboss following the art).
- **Around it**: playmats, wood, granite, a blue deck box, binder pages, plain paper, or a folder of real
  surface photos, all in perspective on the table plane; piles of other cards under it (and sometimes one
  across it); a finger over a corner; then the phone: vignetting, defocus, motion blur, auto exposure and
  white balance, shot and read noise, tone curve, sharpening, JPEG and the downscale.

```python
from pbr.render import render_batch          # with <lab> on sys.path
out = render_batch(card_images, seed=1, device="cuda", size=(853, 640))
out.scene, out.card_quad, out.sleeve_quad, out.crop, out.meta   # crop: the whole card, 224 x 224
```

`card_images` may be arrays, paths or a tensor; only the chunk being rendered (its cards and the few its
piles and binder pages show) is decoded and on the device, and the chunk size never changes a picture. The
camera backs off until the whole outline (tilt, roll and bend included) is in frame and every point of the
printed face is in front of it and facing it (a bend no distance could show from the front is damped
first), and the crop follows the bent sheet (`crop_mode="surface"`, or `"quad"` for the corner
homography), so a curled card loses no print. The CLI refuses a folder that already holds a dataset unless
given `--overwrite` (deletes only its own files: `labels.jsonl`, `scene_NNNNNN.jpg`, `crop_NNNNNN.jpg`
and `.pbr_tmp_*` temp files) or `--resume` (keeps the valid rows of `labels.jsonl` and renders only the
missing ids, with the same seeds and the same pile and binder neighbours, so the same bytes); each image
is written to its own `.pbr_tmp_` file and renamed before its row is added.

```sh
cd <lab> && python -m pbr.render cards/*.jpg --out /tmp/pbr --count 64 --device cuda --set foil=surge
python -m pbr.contact sheet.jpg --plain A.jpg --dark B.jpg --traditional C.jpg --surge D.jpg --etched E.jpg
python -m pytest pbr/test_pbr.py -s          # or python -m unittest pbr.test_pbr
```

Quads are TL, TR, BR, BL in scene pixels (OpenCV's pixel centres), the projected true 3D corners; the tests
find the rendered card's edges and check they meet within 1 px of them. Every random draw comes from one
seed per capture (`meta` keeps them all, and `overrides` fixes any). At 853 × 640 (rendered at twice that and
downscaled) a Mac's MPS makes about one capture a second; render smaller scenes, or `work_scale=1.5`, for
crops. Use public card images only (Scryfall's), never people's scan photos, and keep renders and contact
sheets out of the repository.
