---
title: Edit a deck
routes:
  - /decks/:id/edit
files:
  - web/src/decks/EditListPage.tsx
  - web/src/decks/edit-list.css
  - web/src/decks/editList.ts
  - web/src/decks/AddCards.tsx
  - web/src/components/SearchPicker.tsx
  - web/src/components/search-picker.css
looked: 2026-12-31 89f73c2cd37d local copy with card data only and a made-up account, laptop and phone
worked: 2026-12-31 89f73c2cd37d local copy with card data only and a made-up account, laptop and phone
---

The list as text, with a card search beside it that adds or removes in one press.

## Works

- Add and remove a card from the search; the text and the count follow.
- With nothing typed, Cards that fit this deck shows four, yours first, each with why it's there and what it costs; Add puts one in the text, and typing a search takes their place.
- Show all adds the rest and Strong in most decks. A price limit hides dearer cards, but none you have a free copy of, and is still set after a reload.
- To take out shows four of the deck's own cards, each with why; Remove takes the line out of the text and Add puts it back. The Stats tab's See what could come out opens on it. A list under 95 cards has none.
- A line that matches nothing is named, and nothing else is lost.
- Leaving with changes asks first. Save makes a new version in History.

## Look for

- The save bar stays in reach on a phone with the keyboard up.

## Open

- The check boxes in the list are smaller than 20 px (phone, 27 Dec 2026).
