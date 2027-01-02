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
looked: 2027-01-02 068cecb99cca local server with made-up data, laptop and phone: only the calibration log's average, two sheets too far apart, unticked and used
worked: 2027-01-02 068cecb99cca local server with made-up data, laptop and phone: only the calibration log's average, two sheets too far apart, unticked and used
---

Line the backs up with the fronts, and the cuts with the print, for one print profile, with no project open.

## Works

- The default profile is chosen, or the one in the address (`?profile=`). Choose another: its own numbers and logs show.
- Make the calibration sheet and its cut file: both match the profile's paper, marks and numbers.
- Backs: type readings and press Use these numbers. They show under Saved in this profile, the sheet is in the log, and a reload keeps both.
- Cut: the same for where the cut landed, starting from the sheet you just made.
- The print steps name the paper size to choose, the profile's own.
- Type a number by hand: nothing is saved until Save, and the page says so.
- Add a paper: it offers your papers that have no profile with this printer, and a new one. The form says the layout first. One saved as another size is laid out for that size (Letter to A4: 8 cards, 4 × 2 landscape, 3 marks), a new one keeps the size chosen, one with no size saved says it copies the layout, and a size with no layout can't be added.
- The paper's saved size isn't the profile's page: the page says so above the steps and changes nothing. With no size saved, or the same size, it says nothing.
- Add a paper, Back alignment: it offers your papers with backs saved for this printer, turned the same way. Copy one: the new paper opens with those numbers, its notes say where they came from, and it still says no sheet is logged. A paper with its own already shows them and offers no copy.
- Added without copying, the paper opens with the cutter's offset, backs that say Not calibrated for this paper yet, and no sheets in its calibration log. The cut log is the cutter's, so its sheets are there.
- Change the Cut offset on one paper: another paper with the same cutter and mat has it too. Change the backs: the other paper's stay.
- Choose the other mat: its own offset shows, or Not tested on this mat yet.
- Read a sheet with another of your papers named on it: that paper gets the numbers, and this one's stay.
- Two sheets in the log more than 1.5 mm apart: it says Too far apart and Use the average can't be pressed. Untick one and it can.
- Note a Studio calibration: a new cut test is asked for, and cuts from before it leave the average.
- Type a number without saving, switch paper and back: it's still there, unsaved, and the other paper never had it.
- Type a number, and switch the profile's mat, paper or cutter on another device before pressing Save: it says what the profile has now, saves nothing, and the number stays to save again. The same with a sheet's readings.
- The list says each profile's printer and paper once, in the name or after it, and says when one isn't set.
- Edit details: choose another paper, or name a new one. The list shows it, with that paper's numbers and log.
- With no profile, Make a profile makes one and carries on.

## Look for

- Switching steps keeps what's typed in the others.
- A project's Layout, Backs and Cutter share these readers: check one there too.

## Open

- Offline, Save says Saving… until the connection is back, and then saves. A laptop shows Offline in the rail; a phone says nothing more (29 Dec 2026).
- A cut log row can say "right −0.00" (29 Dec 2026).
