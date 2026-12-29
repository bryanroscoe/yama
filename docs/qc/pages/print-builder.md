---
title: Print proxies: the builder
routes:
  - /print/:id
files:
  - web/src/print/
  - packages/core/src/print/
looked: 2026-12-29 2497a43277d5 laptop and phone, the Print dialog only, made-up answers instead of a server: A4 with and without the cutting steps; the rest was looked at earlier today, before the first-sheet warning moved
worked: 2026-12-29 60d5c72a645d laptop and phone, a real server with made-up data and uploaded pictures: every step, on A4 with Silhouette marks and a plain Letter layout; MPC Autofill's and Scryfall's pictures not reached
---

One project: its cards, the sheet and the layout, down to the PDF and the cut file.

## Works

- Change a card's picture, its back and its count. The sheet follows, and Undo goes back.
- Each Layout tab's settings show on the sheet at once.
- Make the PDF: its pages match the preview, and the numbers match the paper chosen.
- Use, edit, make and delete a profile.
- The project, a profile or a form's paper isn't the size it's laid out for: Layout says so and changes nothing.
- On a project that follows its profile, measure again on Calibrate: its numbers change by themselves. Type one: it says the project has its own, and Use the profile's puts it back.
- A project made before profiles had equipment keeps its numbers, and Layout says so.
- Reload: everything is as it was left.

## Look for

- Look at 1440, 1100 and 900 px wide as well as a phone: the side panes change at each.
- Every option that suits nearly everyone says Recommended, and only one per choice.
- Card rows keep their height while a long list scrolls (they once squashed: conventions.test.ts, "scrolling CSS grids").

## Open

- The project's name is cut, with no way to see all of it (phone, 27 Dec 2026).
- The buttons beside the name don't share a middle line: Print sits higher than Share, Undo lower (laptop, 27 Dec 2026).
- Columns and Rows cut "As many as fit" short in the side pane (laptop, 27 Dec 2026).
- The picture picker says "Filter 1 images" (27 Dec 2026).
- The sheet preview doesn't show Missing bleed or the colour settings (Brightness and the rest); only the PDF has them (29 Dec 2026).

## Leave alone

- `middle-dot` `pp-pdf-text`: the project's name, as typed, on the sheet.
