---
title: Game history
routes:
  - /table/games
  - /table/games/:id
files:
  - web/src/table/GameHistory.tsx
  - web/src/table/gameHistory.css
  - web/src/table/GameDetail.tsx
  - web/src/table/HistoryEditor.tsx
  - web/src/table/historyEditor.css
  - web/src/table/RecentGameRows.tsx
  - web/src/table/history.ts
  - web/src/table/logEdit.ts
  - web/src/components/ArtMosaic.tsx
looked: 2026-12-27 33534350ec51 laptop and phone, first screens, production
worked: never
---

Every game played or logged, and one game's page: who won, how, and each turn.

## Works

- A game opens from the list, and Back returns to the same place in it.
- Editing a logged game changes the playgroup's stats too.
- Log a game played without Yama, offline as well.

## Look for

- A draw and a game with no winner have no empty winner's art.
- Long player and commander names on a phone.

## Open

- Every finished game says "Finished"; only the others need a word (27 Dec 2026).
- Each row has its own "Select game from" line, so half the list is check boxes (27 Dec 2026).
- The filter buttons wrap into uneven rows (phone, 27 Dec 2026).
