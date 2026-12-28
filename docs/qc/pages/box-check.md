---
title: Check a box
routes:
  - /collection/check/:id
files:
  - web/src/pages/BoxCheckPage.tsx
  - web/src/pages/boxCheck.ts
looked: never
worked: never
---

Scanning what is really in a box and sorting out what belongs elsewhere.

## Works

- Each card lands in the right list: here, elsewhere, not in the collection, not scanned.
- Nothing changes until it's tapped, and leaving keeps the check.
- With Keep going on, over the camera a card filed elsewhere keeps its message until the next card's answer; one that's here clears by itself.

## Look for

- Over the camera a message says where the card is, never "below": there's nothing there to press.
- Two copies of one card in different printings: each is told its own answer.
