---
title: Print proxies: equipment
routes:
  - /print/gear
files:
  - web/src/print/GearPage.tsx
  - web/src/print/GearParts.tsx
  - web/src/print/Presets.tsx
  - web/src/print/print.css
looked: 2026-12-29 6fe9dbff7c3f local copy with made-up data, laptop and phone, every step; the papers merged had one log between them
worked: 2026-12-29 6fe9dbff7c3f local copy with made-up data, laptop and phone, every step; the papers merged had one log between them
---

The printers, papers and cutters print profiles are made of: notes, what was measured, and what to choose in the computer's print dialog.

## Works

- Add a printer, a paper with its size and a cutter; edit the notes on one. A reload keeps them.
- Add print dialog settings to a printer with a paper, then an alternative, and make that the one to use. The Calibrate page and a project's Print dialog show it.
- Two profiles disagree on a number: the question shows both. Use one: both profiles have it and the question goes.
- Note a Studio calibration on the cutter: it asks for a new cut test, and older cuts leave the average on Calibrate. Take it back: they return.
- Merge two papers: it asks first, the one kept has its own numbers and both logs, and the other's profiles are on it.
- Profiles show one to a line, a name with commas in it still reading as one.
- Delete is offered only on one no profile uses.

## Look for

- A printer with a paper nobody calibrated says Not calibrated, never 0.
- Every preset field is optional, and only the ones filled in show.
