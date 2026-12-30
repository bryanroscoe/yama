---
title: Precons, signed in
routes:
  - /lab
  - /lab/p/:id
files:
  - web/src/lab/Precons.tsx
  - web/src/lab/PreconDetail.tsx
  - web/src/lab/Upgradeability.tsx
  - web/src/lab/confidence.tsx
  - web/src/lab/Evidence.tsx
  - web/src/lab/lab.css
looked: 2026-12-29 5ef8df8d3979 the table and two decks, laptop and phone, local copy
worked: never
---

Every Commander precon ranked, with the evidence behind each number and your own results.

## Works

- Sort by each column, filter by set, and show only the ones you own.
- A precon opens, and Back returns to the same place in the table.

## Look for

- Every rate has its number of games and its source date beside it.
- The table on a phone keeps the name and the main number in view.

## Open

- In the signed-in table the price takes four lines under each deck's name, more than the deck itself, so five decks fill a screen (27 Dec 2026).
- Links in the public table are 16 px tall (27 Dec 2026).
- A deck's Real games over time names an internal field, `commander_source`, in its small print (29 Dec 2026).
