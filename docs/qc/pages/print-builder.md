---
title: Print proxies: the builder
routes:
  - /print/:id
files:
  - web/src/print/
  - packages/core/src/print/
looked: never
worked: never
---

One project: its cards, the sheet and the layout, down to the PDF and the cut file.

## Works

- Change a card's picture, its back and its count. The sheet follows, and Undo goes back.
- Each Layout tab's settings show on the sheet at once.
- Make the PDF: its pages match the preview, and the numbers match the paper chosen.
- Use, edit, make and delete a profile.
- Reload: everything is as it was left.

## Look for

- Look at 1440, 1100 and 900 px wide as well as a phone: the side panes change at each.
- Every option that suits nearly everyone says Recommended, and only one per choice.
- Card rows keep their height while a long list scrolls (they once squashed: conventions.test.ts, "scrolling CSS grids").

## Open

- The project's name is cut, with no way to see all of it (phone, 27 Dec 2026).

## Leave alone

- `middle-dot` `pp-pdf-text`: the project's name, as typed, on the sheet.
