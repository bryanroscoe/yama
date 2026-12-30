---
title: Plans
routes:
  - /decks/plans
  - /decks/plans/archived
  - /decks/plans/settings
  - /decks/plans/:key
  - /decks/plans/d/:key
  - /decks/plans/archived/:reportId
  - /decks/plans/archived/:reportId/:deckKey
  - /decks/research
  - /decks/plan
files:
  - web/src/plan/
  - web/src/research/
looked: 2026-12-30 c9df2c63fa18 local copy, laptop and phone, first screens of the list or deck page only
worked: never
---

A set of swaps for a deck, usually made by an assistant: what changes, why, and what's left to get.

## Works

- A plan opens from Plans and from its deck, and shows the same thing.
- Mark a change installed, offline too.
- Archive a plan and bring it back.
- Every old address under /decks/plan and /decks/research opens its new home.

## Look for

- Every change shows both cards and its reason.
- People never see planner words: promote, tracked, note deck.

## Open

- An old note's text is one unbroken paragraph, screens long when it lists cards (27 Dec 2026).
- A build's header prints the artist's credit over the commander's name (phone, 27 Dec 2026).
- A build's note links are 28 px tall (phone, 27 Dec 2026).

## Leave alone

- `middle-dot` `plans-list-main`: note names people and assistants typed.
- `middle-dot` `note-`: build names inside saved notes.
