---
title: Add a deck
routes:
  - /decks/import
files:
  - web/src/decks/ImportPage.tsx
  - web/src/decks/ImportParts.tsx
  - web/src/decks/import.css
  - web/src/decks/importLogic.ts
  - web/src/decks/useListImport.ts
  - web/src/decks/listReading.ts
  - web/src/decks/VisibilityChoice.tsx
  - web/src/decks/ChooseHandle.tsx
looked: 2026-12-30 c353ea198e5b local copy, laptop and phone, first screens
worked: never
---

Paste a list, or bring one from another site, choose who can see it, and save.

## Works

- Paste a list with a commander, a sideboard and one misspelt name: the groups are right, and the name offers fixes.
- Fixes to lines survive more typing.
- Who can see it starts as the account's setting and is remembered.
- Saving opens the new deck.

## Look for

- After reading a list the box shrinks, and the save bar stays in view on a phone.
