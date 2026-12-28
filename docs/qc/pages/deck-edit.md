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
looked: 2026-12-28 e4fd4175d6d0 local copy with a seeded account, laptop and phone; also a draft whose new commander rules out what was offered
worked: 2026-12-28 e4fd4175d6d0 local copy with a seeded account, laptop and phone; also a draft whose new commander rules out what was offered
---

The list as text, with a card search beside it that adds or removes in one press.

## Works

- Add and remove a card from the search; the text and the count follow.
- With nothing typed, Cards that fit this deck shows four, yours first; Add puts one in the text, and typing a search takes their place.
- A line that matches nothing is named, and nothing else is lost.
- Leaving with changes asks first. Save makes a new version in History.

## Look for

- The save bar stays in reach on a phone with the keyboard up.

## Open

- The check boxes in the list are smaller than 20 px (phone, 27 Dec 2026).
