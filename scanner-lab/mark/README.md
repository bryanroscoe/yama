# The finish mark on saved strips

Reads the star or dot on every saved scan photo's collector strip, by its shape
(`web/src/scanner/mark.ts`, what the scanner runs) and by its text (PaddleOCR in Node, read the way
the scanner reads a line), so the photos get a finish label from the card itself
([docs/scanner.md](../../docs/scanner.md), "The mark by its shape").

People's scan photos stay where they are kept (saget). Build the bundle in a checkout, copy the one
file over, and run it there; only the labels and aggregate numbers come back, and the labels stay
private with the corpus like `foil_eval.py`'s.

```sh
# in a checkout (Vite's rolldown bundles it; onnxruntime-web and jpeg-js stay outside)
node scanner-lab/mark/build.mjs /tmp/mark-backfill.mjs
node scanner-lab/mark/build.mjs /tmp/mark-debug.mjs debug.ts

# where the photos are, in a task directory with `npm i onnxruntime-web jpeg-js`
# m.jsonl: one {"id", "strip": ".../<owner>/<id>/strip.jpg", "set": "trk"} per line
nice -n 19 node mark-backfill.mjs --manifest m.jsonl --out results.jsonl --paddle paddle/
nice -n 19 node mark-debug.mjs dbg/ some/strip.jpg   # draws the rows and blobs it saw
```

Without `--paddle` only the shape is read (about 4 ms a strip). With it, each strip's text is read
too (`det.onnx`, `rec.onnx` and `dict.txt` in that directory: the PP-OCRv5 files the web app
loads, `web/src/scanner/paddle.ts`),
about a second a strip on one thread; split the manifest to run several at once. A rerun resumes
from what `--out` already has.

Each output line has `glyph` (the shape read with the photo's set code length), `glyphAny` (with
the default length of 3), `text` (the reads) and `votes` (`finishMarks` on them). For labels, take
a photo's finish from the shape and the text where they agree or only one read it; leave out
photos where they disagree, unless the strip has been looked at. Write them as `foil_eval.py`
wants them (`{"<id>": {"finish": "foil" | "nonfoil", "source": "mark-shape" | "mark-text" |
"mark-both"}}`) to score the sheen against the card's own mark.
