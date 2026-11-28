# Scanning old cards: no collector number, and printings that look alike

Status: In progress, 28 Nov 2026. Step 1 is built, and numbers glued to their totals on 2003 to 2014 frames are read (docs/scanner.md, "Numbers on 2003 to 2014 frames"); the rest is proposed. Asked for by Bryan,
28 Nov 2026: "it's really not handling the old cards well at all. You're going to have a bunch of
old cards to figure out how to properly recognize here in a bit."

## What 37 real scans showed (28 Nov 2026) [ran]

Scanner diagnostics from one evening's scans with the Android app's own camera: 37 cards whose
candidate printings were from before 1995 (Alpha to Revised, Collectors' Edition, Arabian Nights,
Antiquities, the 30th Anniversary Edition, Summer Magic and Foreign Black Border). Read with the MCP
tools (`list_scan_diagnostics`, `get_scan_diagnostic`).

- **The card was named right every time** (by its art, or by a typed name twice when the art search
  failed). Old cards' trouble is the printing, not the card.
- **The collector line had nothing to read.** No frame of any of the 37 read a set code or a number:
  the line is "Illus. Artist", and close-ups read the type line or nothing. Six cards ran the 12 to
  16 s hold-and-read, then the close-up (about 180 close-up frames, none useful); those six took a
  median of 39 s, one 111 s. Named to filed took a median of 18 s (p90 42 s), nearly all of it the
  line or the person picking.
- **The border read worked on none of the 35 it ran on.** Most failed because fewer than three
  sides differed from the table (a white border on a light table, a black one on a dark table), or
  a side's band landed on the card's coloured frame or on the table: on old cards the card finder's
  outline is often a little off on the left and bottom. Where it would have read white, the sleeve
  check (the band further in) would have refused several, since on an old card that band is the
  coloured frame, not the border.
- **The printing look ordered well but never settled.** Its best was the printing filed in 29 of
  35, and in the top two in 32. A black-bordered card's top look was black-bordered 14 times of 14;
  a white-bordered card's top was white 16 times of 21. Collectors' Edition and its international
  twin always scored exactly alike (only their backs differ), so wherever they led, the lead was 0.
- **One card got half its printings.** Scryfall gives Revised Plateau (and Summer Magic and Foreign
  Black Border) a different artwork id from Alpha, Beta and Unlimited's, though the picture is the
  same, so the art match offered one half or the other. The other duals scanned share one id.
- **Several filed printings look wrong on the photo** (a white-bordered card filed as Alpha, a
  Revised wording filed as Collectors' Edition). Picking among seven alike printings by hand is
  error-prone, which is the case for the scanner doing more of it.

## Step 1: don't read a line that has no number (built 28 Nov 2026)

Collector numbers started with Exodus (15 June 1998). When no printing left to choose from was
released before then (`printings.ts` `nothingToRead`), the scanner doesn't read the line at all: no
first read, no hold and read, no close-up. The list stays in the look's order and says why
("These printings are from before cards carried collector numbers"). When any printing in the list
carries a number (the 30th Anniversary Edition's retro cards print one, small, at the bottom
centre), it reads as before. Saves the 12 to 16 s and the close-up on every such card.

## Next steps (proposed)

1. **A border read for old cards.** Find the card's own edge from where the border meets the table
   rather than trusting the outline, compare the border band with the coloured frame just inside
   it (not with the table), and allow a warm light's tint. White against black splits Unlimited,
   Revised and Summer Magic from Alpha, Beta, Collectors' Edition and Foreign Black Border: the
   biggest single split among old printings. Measure on the kept scan photos before turning it on.
2. **Treat front twins as one.** Collectors' Edition and International Collectors' Edition (and any
   printings whose fronts are the same picture) are one choice for the look's lead and the list,
   with the finish of the two asked once if it matters. Then the look's lead means something again
   and "settles when sure" can work on old cards.
3. **The same picture under two artwork ids.** For an old-frame card, also offer the same card's
   printings by the same artist under another artwork id when the art model scores them alike
   (Plateau's Revised and Alpha pictures), so the list isn't half.
4. **Rules text as evidence.** The dual lands' Revised wording ("Add either...") differs from
   Alpha to Unlimited's ("Counts as both..."); the text reader already reads the box for the title
   check. A short list of such wording changes would split Revised from Unlimited without the border.
5. **Corners.** Alpha's corners are rounder, Collectors' Edition's square. Only where the photo keeps
   the corners; measure first.
6. **Set lock as a habit for old binders.** Offer to lock the set after a few cards in a row from one
   old set.

Each needs the same real photos to check against; the scan photos kept since 22 Nov have the whole
card at up to 1,100 px. Steps 1 to 3 are the most likely to pay off.
