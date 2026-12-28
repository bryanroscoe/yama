---
title: The scanner
routes:
  - /scan
files:
  - web/src/scanner/
  - web/src/pages/RecentScans.tsx
  - web/src/pages/scanClose.ts
looked: never
worked: never
---

Scanning cards into the collection with a camera. docs/scanner.md is its own reference.

## Works

- Scan three cards: each is named, filed in the box chosen under Put in, and can be undone.
- Wrong printing corrects one, and the count stays right.
- Close the scanner by accident: Recent scans has everything.
- Refuse the camera: the page says how to allow it, and a photo still works.

## Look for

- Use a real phone. A desktop browser and the emulator don't show the camera's own problems.
- Nothing covers the card's bottom left corner, where its number is.

## Open

- The first question, Exact or fast printings, has two primary buttons and no recommended one (27 Dec 2026).
