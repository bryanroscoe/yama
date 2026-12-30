---
title: Decks
routes:
  - /decks
files:
  - web/src/pages/Decks.tsx
  - web/src/pages/decks.css
  - web/src/components/decks.css
  - web/src/decks/DeckIndexTools.tsx
  - web/src/decks/deckIndex.ts
  - web/src/decks/preconRates.ts
  - web/src/decks/PublicDefaultPrompt.tsx
looked: 2026-12-30 52c9c294a40b local copy, laptop and phone, first screens
worked: never
---

Your decks as art tiles: find one, see where it stands, open it.

## Works

- Search by deck and by commander; filter by folder, color and bracket; sort each way. A reload keeps them.
- A filter that matches nothing says so and offers to clear it.
- New deck leads to adding one, and Back returns here.

## Look for

- Tiles in a row are the same height, with the longest name and with no art.
- The price has its date and source once under the grid, not on each tile.
- On a phone the filters fold behind one button.
