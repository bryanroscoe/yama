# The scanner's models, and where they live

Bryan, 25 Nov 2026: "Where are we saving this model that we're creating here? I have no idea what
kind of model we're creating at all. It's just kind of happening on the side." This page answers
that in one place. The detail of each (how it was measured, what was tried) is in
[scanner.md](scanner.md) and the lab's own notes ([scanner-lab/README.md](../scanner-lab/README.md),
[scanner-lab/LOOK.md](../scanner-lab/LOOK.md)).

## What runs when a card is scanned

The camera's picture goes through four steps. Three are small neural networks Yama trained itself,
each a few megabytes, running on the phone (in the app's own code on Android, or in the web page).
The fourth, reading text, is someone else's.

| Step | Default model | What kind of model | Trained on | Since |
|---|---|---|---|---|
| **Find the card**: its four corners in the picture, even with a finger over one or other cards under it | `yama-corners-20261124` | MobileNetV3-Small (an image network made for phones) with a small head that votes where each corner is, on a 256 px window. 4 MB. | Pictures Yama makes itself: Scryfall card images pasted onto tables, tilted, lit, sleeved, with fingers, and since 24 Nov tossed onto piles of other cards. Tens of thousands of such windows. Started from ImageNet weights. | 24 Nov 2026 (20 Nov version before it) |
| **Name the card by its art**: turn the art into 128 numbers and find the nearest artwork | `yama-art-20261202-cascade` | MobileNetV3-Small embedding network. 5 MB. The "cascade" is the same weights, trying the two commonest frame styles first. | Fine-tuned from ManaVault's open model (MPL-2.0) on simulated phone captures: sleeves, glare, blue deck boxes, plus three-mode synthetic surge foils and heavy foil glare (2 Dec). The artworks it compares against are ManaVault's gallery of every card's art, plus the art of newer cards, which Yama's server adds itself after each card import. | 2 Dec 2026 (18 Nov version before it) |
| **Tell printings apart** that share one artwork: compare the card with each printing's picture | `yama-look-v1` | Two small embedding networks: one for the set symbol's area, one for the whole card. 9 MB. | Scryfall pictures of the 78,000 printings that share art with another, through simulated captures. | 20 Nov 2026 |
| **Read the text**: the title, and the set code and number in the bottom corner | ML Kit (Google's, in the Android app); PaddleOCR or Tesseract in a browser | Not Yama's; nothing trained here. | | |

Each step has options in Scan settings, Models (the earlier versions, ManaVault's own), and the
server can withdraw a broken one for everyone (`YAMA_SCAN_WITHDRAW`).

## Where the files are

- **The models phones run** are files attached to GitHub releases of this repository, which is
  public: [`scanner-art-20261202`](https://github.com/bryanroscoe/yama/releases/tag/scanner-art-20261202)
  (the surge-foil art model, cascade and checkpoint), [`scanner-models-20261124`](https://github.com/bryanroscoe/yama/releases/tag/scanner-models-20261124)
  (the card finder), [`scanner-models-20261120`](https://github.com/bryanroscoe/yama/releases/tag/scanner-models-20261120)
  (the 20 Nov finder, the 18 Nov art cascade), [`scanner-art-20261118`](https://github.com/bryanroscoe/yama/releases/tag/scanner-art-20261118)
  (the 18 Nov art model) and [`scanner-look-20261120`](https://github.com/bryanroscoe/yama/releases/tag/scanner-look-20261120)
  (the look models). Each release's notes say what the model is and how it measured.
- **What picks them**: `MODELS` in [server/src/scan.rs](../server/src/scan.rs) pins each file's
  address, size and SHA-256, and which is each step's default. After a deploy the server downloads
  any it doesn't have into its data folder on saget (`data/scan-bundle/<bundle>/`) and checks the
  hash; phones download them from Yama's server and keep them.
- **The code that trains them** is in [scanner-lab/](../scanner-lab/) in this repository:
  `corners_*.py` and `pile.py` for the card finder, `train.py` and the rest for the art model,
  `look_*.py` for the look.
- **Checkpoints to train further from** (PyTorch `.pt` files): the art model's (`yama-art-20261202.pt`),
  the card finder's (`yama-corners-20261124.pt`, added 25 Nov 2026) and the look's (`yama-look-v1-card.pt`,
  `yama-look-v1-symbol.pt`) are in their releases beside the ONNX files.
- **The training data and scratch** are only on Bryan's Mac, in
  `~/Developer/.agent-tasks/scanner-model-lab/` (about 14 GB): Scryfall card images, the made-up
  training pictures, checkpoints of every run, and copies of scan photos shared from his own account
  for testing (people's data: never committed or published). Its `MANIFEST.md` lists every folder,
  why it's kept and when to review it. All of it but the scan photos can be made again with the
  lab's scripts; the scan photos stay on the server.

## Making a model the default

A new model is published as a release asset first, then a pull request pins it in `MODELS` as an
option or the default, with its measurements in [scanner.md](scanner.md) and a decision in
[ARCHITECTURE.md](../ARCHITECTURE.md). Merging deploys it like any change: the server downloads the
file, and phones switch to it the next time the scanner opens. Until the server has the file, the
model before it stands in (`STANDS_IN`).

### Surge foil follow-up (1 December 2026)

The lab can now curate retained camera photos by copy finish subtype and run a bounded art
fine-tune against the current gallery supplement ([lab instructions](../scanner-lab/README.md#surge-foil-real-photo-training)).
The printing's `surgefoil` promo tag is not evidence that a photographed copy is foil: MSC and
TRC include mixed-finish printings. Photo-specific finish evidence is
required; catalog finish availability is separate, and ambiguous copies remain unknown. This adds a training workflow, not a deployed
visual finish classifier. Model defaults change only after evaluation supports promotion.

The first pass used 214 accepted scans with identifiable printing/artwork metadata from 633
recent retained photos. Visual inspection supplied 32 surge finish labels; metadata alone supplied
none. Names were split before training, so repeated photos and other printings of a card stayed
together. The run fine-tuned the deployed art checkpoint for three epochs at learning rate 0.00001.
In the controlled all-cut replay, the initial and candidate models both named 4/6 confirmed surge
validation photos and 2/6 confirmed surge test photos correctly. This tiny test does not support
promotion. The deployed model stays unchanged. The next experiment needs more distinct, verified
surge cards and verified ordinary-foil/nonfoil controls, plus detector, orientation and native
cascade replay; accepted scans alone cannot reconstruct the frames that failed before acceptance.

### Surge foil art model and scanner fixes (2 December 2026)

A second pass replaced the 12-step real-photo fine-tune with synthetic surge-foil training (`scanner-lab/surge_synth_train.py`, `sim.surge_foil` and `sim.heavy_foil_glare`) from `yama-art-20261118` across 24,000 clean card crops, with all 477 card names appearing in any real evaluation set strictly held out and masked from CosFace logits. The resulting model (`yama-art-20261202` and `yama-art-20261202-cascade`, release [`scanner-art-20261202`](https://github.com/bryanroscoe/yama/releases/tag/scanner-art-20261202)) improved upright top-1 on 34 real Dec 1 surge foils from 61.8% to 82.4% (lock-eligible 38.2% → 55.9%, 0 wrong) and on 38 independent public real surge foil photos from 81.6% to 89.5% (lock-eligible 65.8% → 76.3%), while preserving non-foil controls and keeping out-of-gallery Pokemon false locks at 0/50. Paired with the `matchAt` 180° flip guard, end-to-end surge foil replay rose from 58.8% / 35.3% to 76.5% / 52.9% (0 wrong). `yama-art-20261202-cascade` is now the art slot's default, with `yama-art-20261118-cascade` and `yama-art-20261118` retained as options and stand-ins ([scanner.md](scanner.md#surge-foils-2026-12-02)).
