---
name: yama-print-offsets
description: Measure a printed and cut sheet from photos and set Yama's back alignment (Turn the backs, Backs right, Backs down) and Cut offset through the Yama MCP. Use when someone sends photos of a calibration sheet or cut proxy cards, says the backs or the cut are off, asks for a sheet to be read or calibrated, or sets up a new printer, paper or cutter.
---

# Read a cut sheet, and set the offsets

The rules are in [docs/print-alignment.md](../../../docs/print-alignment.md): whose fault is whose,
which way each number goes, and when not to average. **Read it first.** The Yama MCP returns the same
text from `get_print_profiles` with `guide` true. This skill adds the measuring.

1. **The sheet.** `get_print_profiles` with the profile's name, for its settings, log and notes. Get
   the PDF that was printed (often still in the person's Downloads) and read its small print for what
   it was printed and cut with. Without the PDF there is nothing to measure against: ask for it, or
   read the sheet's own scales by eye.
2. **The photos.** Cut cards face up, and the same cards turned over, from straight above. Look at each
   photo and note about where the middle of each card is, in pixels of the original picture (a viewer
   may show it smaller).
3. **Line them up** in a scratch folder outside the repository:

   ```sh
   R=.claude/skills/yama-print-offsets/read_cut.py
   uv run $R cards sheet.pdf 1 fronts.jpg --cards "1:275,434 2:508,455 ..." --out $T/fronts
   uv run $R cards sheet.pdf 2 backs.jpg  --cards "1:747,1292 2:808,982 ..." --out $T/backs
   ```

   Cards go by number: across, then down, as that page reads. A calibration sheet prints them (`Front 3`,
   `Card 3`); printed cards don't, and one numbered from the wrong corner turns the backs the wrong way
   with nothing to show for it. For printed cards add `--match picture`; when they don't lie as on the sheet, `--angle 0
   --scale 3.9` too (pixels per mm: a card is 63 by 88 mm).
4. **Check the match.** In every `over-N.png` the red print must lie on the photo's own. Anything marked
   `check it`, or off by a line, is misplaced: move that card's point and run it again, or leave it out.
5. **Read the edges** in `edges-TB-*.png` and `edges-LR-*.png`, by eye: where the card ends, not where its
   shadow or the mat's shine does. A tilted edge is read at its middle. The marks already carry the
   sign, whichever way up the card was printed or photographed, so write down what they say:

   ```json
   {"1": {"T": 1.05, "B": 1.05, "L": 0.1, "R": 0.2}, "2": {"T": 0.8, "B": 1.1, "L": 0.0, "R": 0.3}}
   ```

   `uv run $R sum readings.json` averages opposite edges, for `cut_backs` and `cut_fronts`, and names a
   card whose two edges don't fit each other.
6. **Check against the last sheet** in the log. More than about 1 mm away: measure the paper gauges on the
   leftover front before changing anything.

   ```sh
   uv run $R frame sheet.pdf 1 fronts.jpg --gauges "1:164,973 2:944,1028 ..." --out $T/frame
   ```

   The places are the gauges' own numbers in the photo. Read `edges-frame.png` and give `sum` one
   `"frame": {"T": 0.45, "B": 0.03, "L": 0.3, "R": 0.0}`.
7. **Save it** with `record_print_calibration`: `printed_with` from the small print, `fed`, `cut_backs`,
   `cut_fronts`, and a note of which photos it was read from. The readings are as the page reads, so
   `upside_down` stays false. Set the numbers as the guide says, put why in the profile's notes, and
   tell the person what changed, how sure it is, and which PDFs to download again. Cut offset goes
   through `record_cut_check`.

`uv` fetches what the script needs. Photos and PDFs are the person's own: never commit them, and
delete the scratch folder when you finish.
