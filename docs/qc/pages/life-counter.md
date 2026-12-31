---
title: Life counter
routes:
  - /play/table
  - /table
  - /table/play
  - /table/join/:gameId
files:
  - web/src/table/
  - web/src/components/GameCapture.tsx
  - web/src/components/DeckPicker.tsx
  - web/src/components/GamePicker.tsx
  - web/src/components/gamePicker.css
  - web/src/components/pickerPlacement.ts
looked: never
worked: never
---

Setting up a game at a real table and counting it: one device in the middle, or every phone joined by QR code. It has to work offline, upside down and at arm's length.

## Works

- Set up four players, start, change life by tap and by hold, pass the turn, undo and redo.
- Pick decks fills your seat and a lent one with two of your decks; Keep holds one, Another match changes the other, and a friend's own deck stays.
- Commander damage takes life too, and 21 from one commander asks about a knockout.
- Reload mid-game, and cut the connection mid-game: nothing is lost.
- A second phone joins by the code, changes its own seat, and both show it.
- Finish: how it was won and how fun it was save, and the game is in Game history.
- Limited and Constructed ask for no commander and can be a best of three.

## Look for

- Each panel and its dialogs face their player.
- Check two, three, four and six players on a phone, both ways up, with the longest commander names.
- Life totals stay readable over the brightest art.
