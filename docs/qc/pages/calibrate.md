---
title: Print proxies: calibrate
routes:
  - /print/calibrate
files:
  - web/src/print/Calibrate.tsx
  - web/src/print/ProfileReaders.tsx
  - web/src/print/CalibrationReader.tsx
  - web/src/print/CutReader.tsx
  - web/src/print/GearFields.tsx
  - web/src/print/GearParts.tsx
  - web/src/print/FeedGuide.tsx
  - web/src/print/Fold.tsx
  - web/src/print/print.css
looked: 2026-12-28 9f710ef716de local copy, 1440 and phone: every step, a new empty account, adding and editing a paper (a number saved elsewhere meanwhile), connection cut, a cut read after another paper's sheet
worked: 2026-12-28 9f710ef716de local copy, 1440 and phone: every step, a new empty account, adding and editing a paper (a number saved elsewhere meanwhile), connection cut, a cut read after another paper's sheet
---

Line the backs up with the fronts, and the cuts with the print, for one print profile, with no project open.

## Works

- The default profile is chosen, or the one in the address (`?profile=`). Choose another: its own numbers and logs show.
- Make the calibration sheet and its cut file: both match the profile's paper, marks and numbers.
- Backs: type readings and press Use these numbers. They show under Saved in this profile, the sheet is in the log, and a reload keeps both.
- Cut: the same for where the cut landed, starting from the sheet you just made.
- Type a number by hand: nothing is saved until Save, and the page says so.
- Add a paper: name it, and it opens with the last one's layout, the cutter's offset, backs that say Not calibrated for this paper yet, and no sheets in its logs.
- Change the Cut offset on one paper: another paper with the same cutter and mat has it too. Change the backs: the other paper's stay.
- Choose the other mat: its own offset shows, or Not tested on this mat yet.
- Read a sheet with another of your papers named on it: that paper gets the numbers, and this one's stay.
- Note a Studio calibration: a new cut test is asked for, and cuts from before it leave the average.
- Type a number without saving, switch paper and back: it's still there, unsaved, and the other paper never had it.
- Edit details: choose another paper, or name a new one. The list shows it, with that paper's numbers and log.
- With no profile, Make a profile makes one and carries on.

## Look for

- Switching steps keeps what's typed in the others.
- A project's Layout, Backs and Cutter share these readers: check one there too.
