---
title: Print proxies: the builder
routes:
  - /print/:id
files:
  - web/src/print/
  - packages/core/src/print/
looked: 2027-01-01 156fd6375178 Real server, made-up data, MPC Autofill's pictures, 1440 and 390 px: Different pictures (its Works step done by mouse, taking one out and back only in the test), the card lines and the sheet; the other steps not. The full-project limit and the question on leaving changed after, checked by test only.
worked: 2026-12-29 e2e0271265dd every step on a real server with made-up data, laptop and phone, uploads only (MPC Autofill's and Scryfall's pictures not reached); 1100 and 900 px looked at
---

One project: its cards, the sheet and the layout, down to the PDF and the cut file.

## Works

- Change a card's picture, its back and its count. The sheet follows, and Undo goes back.
- Different pictures on a card with several copies: press three, the copies are shared out evenly and the sheet has each. Take one out and put it back, move a copy, then Use these pictures. One Undo brings the one picture back. Close, Back or a reload with changes asks first.
- Each Layout tab's settings show on the sheet at once.
- Make the PDF: its pages match the preview, and the numbers match the paper chosen.
- Use, edit, make and delete a profile.
- A new project's double-faced card fills two slots, both with its back face on the backs. Each way under Layout, Backs changes the sheet to match, and each of the two can be marked to reprint.
- Mark cards to reprint, then Add to a reprint project: the new project has them with their own backs, each says where it's from, and the marks are gone here. Undo goes back past it without bringing the marks back.
- The print steps name the paper size to choose, the page the sheet is laid out for.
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
- A double-faced card's name gets a narrow column beside its two pictures, and a long word breaks ("Aberratio-n") (laptop, 31 Dec 2026).
- The picture picker says "Filter 1 images" (27 Dec 2026).
- The sheet preview doesn't show Missing bleed or the colour settings (Brightness and the rest); only the PDF has them (29 Dec 2026).

## Leave alone

- `middle-dot` `pp-pdf-text`: the project's name, as typed, on the sheet.
