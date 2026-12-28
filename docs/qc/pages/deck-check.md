---
title: Check and scan a deck
routes:
  - /decks/:id/check
  - /decks/:id/scan
files:
  - web/src/decks/DeckCheckPage.tsx
  - web/src/decks/DeckScanPage.tsx
  - web/src/decks/deckCheck.css
  - web/src/decks/deckScan.css
  - web/src/decks/deckScan.ts
  - web/src/decks/deckCheck.ts
  - web/src/decks/checkTargets.ts
  - web/src/decks/checkSound.ts
looked: never
worked: never
---

Comparing the physical deck with its list through the camera, and scanning a new version.

## Works

- Scan ten cards: each counts once, and the count left is right.
- A card that isn't in the list is called out, with what to do about it.
- Leave and come back: the check carries on.
- Only what you tap changes the deck or the collection.

## Look for

- The verdict over the camera reads at arm's length and doesn't cover the card.
