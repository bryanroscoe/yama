---
title: Lab: try, compare and runs
routes:
  - /lab/try
  - /lab/compare
  - /lab/runs
  - /lab/runs/batch/:id
  - /lab/runs/:id
  - /lab/runs/:id/decks/:deck
  - /lab/runs/:id/tables/:table
files:
  - web/src/lab/
looked: never
worked: never
---

Simulations: start one, watch it, and read what it does and doesn't show.

## Works

- Start a short run on the local copy; it says the day's limit and what is left.
- A run in progress, a finished one, a stopped one and a failed one each say so in words.
- Drill from a run to a deck, a table and a game, and back.

## Look for

- A difference has its interval, and says when it's too close to call.

## Open

- Batch titles are cramped (#61).
- The deck lists stop flush against the next step: the last row is cut and the heading under it touches (27 Dec 2026).
- The deck source (My decks, Plan lists, Precons) and the engine use two different switches on one page (27 Dec 2026).
- A run's name wraps to five lines beside its picture and status on a laptop (27 Dec 2026).
- A run's deck names wrap to six narrow lines and are cut mid-word (phone, 27 Dec 2026).
- A batch's page is titled with its raw internal name and shows the bug button twice (phone, 27 Dec 2026).
